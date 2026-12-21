import { randomUUID } from "crypto";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import path from "path";
import type { ProcessingJobRow } from "./db";
import { notesRepo, notePagesRepo, tagsRepo, noteTagsRepo, processingJobsRepo, handwritingExamplesRepo, settingsRepo } from "./db";
import { getAIProvider } from "./ai";
import { getHandwritingContext, recordHandwritingCorrection, updateHandwritingProfile } from "./handwritingProfile";
import { CONFIDENCE_THRESHOLD } from "./config";
import { derivePlaceholderTitle } from "./titleGen";
import { findNotesNeedingIndex, indexNote } from "./searchIndex";
import { syncRevisedFromGoogleDoc } from "./google/docsSync";
import { GoogleNotConnectedError, isGoogleConnected } from "./google/oauth";
import { sweepOrphanedPdfSources } from "./pdfSourceCleanup";
import { makeStoredPageUpright } from "./pageOrientation";
import { measureWritingExtent } from "./writingExtent";
// NOT a static top-level import of pdfPrep.ts (see runRasterizePdfJob below) -
// this file is reached from src/instrumentation.ts (which starts the job
// runner at server boot), and a static import here pulls pdf-to-img's whole
// module graph - including its optional native @napi-rs/canvas dependency -
// into that instrumentation-hook bundle. That's a different, earlier load
// path than the one this dependency previously only went through (the
// upload route, loaded lazily per-request), and next.config.ts already notes
// pdf-to-img's own module-load-time behavior breaks when bundled somewhere
// other than plain runtime `require()` - this is another instance of that,
// surfacing as instrumentation-hook-loading failing outright in `next dev`
// (Turbopack) on machines where the platform-specific @napi-rs/canvas
// binary's resolution is at all fragile, even though the exact same
// dependency loads and works fine once actually reached from a request.

// Narrowed from 04-data-model.md's processing_jobs / §28's multi-stage
// pipeline down to the one stage this app actually has: transcription (plus
// the one-time AI tag suggestion, which piggybacks on the same job rather
// than getting its own row, since it's best-effort and non-blocking either
// way - see the try/catch below). ANALYZE_NOTE, GENERATE_SUMMARY, etc. don't
// exist yet, so there's nothing else to stage.
//
// Multi-page notes (02-architecture.md §8: "processed page-by-page for
// TRANSCRIBE ... then merged into one logical note"): this stage is now
// scoped to one *page*, not one note - a job's note_id says which note to
// re-check/aggregate afterward, but the actual transcribe call and its
// result apply to a single note_pages row (job.page_id). A note's pages are
// each enqueued independently at upload time and transcribe fully
// independently; the only cross-page coordination is the note-level status
// aggregate (notesRepo.recomputeStatus) and the one-time tag suggestion,
// which waits until every page for the note has left 'uploaded'/
// 'transcribing' before running once over all pages' merged text.
const STAGE_TRANSCRIBE = "transcribe";
// Note-level sibling of STAGE_TRANSCRIBE: combines every page of a note into
// one AIProvider.transcribeBatch() call at upload time, instead of one
// transcribe() call per page, to avoid resending the system prompt and
// handwriting-context text once per page (see TranscribeBatchInput's doc
// comment in ai/types.ts for the token-cost reasoning). Retry deliberately
// keeps using the per-page STAGE_TRANSCRIBE/runTranscribeJob path below,
// unchanged - re-sending every other already-succeeded page's image just to
// retry one failed page would waste exactly the tokens batching is meant to
// save.
const STAGE_TRANSCRIBE_BATCH = "transcribe_batch";

// One job per uploaded PDF file, enqueued by the upload route instead of it
// rasterizing inline (see api/notes/upload/route.ts's comment - rendering a
// real multi-page scan synchronously took ~15s and was tripping the
// browser's own fetch timeout). Runs the actual per-page rendering
// (pdfPrep.ts's rasterizePdfPages) off the request, then fills in the
// placeholder note_pages rows the upload route already created for this
// PDF's pages (job.payload's pageIds, in order). Note-scoped like
// STAGE_TRANSCRIBE_BATCH, not page-scoped: a failure here means none of
// *this PDF's* pages rendered, not that the whole note failed - other files
// in the same upload (images, or other PDFs) proceed independently.
const STAGE_RASTERIZE_PDF = "rasterize_pdf";

// Rebuilds one note's search index (searchIndex.ts): chunk + embed its
// current transcription. Enqueued whenever a note's content changes -
// transcription finishing, a save from the review screen, restore from
// Trash, a deleted transcription - and once at startup for any note whose
// index is missing or stale. Note-level, no page_id; a failure here only
// fails the job itself (see runOneJob), never the note's pages - search
// being briefly out of date must not look like a transcription error.
const STAGE_INDEX_NOTE = "index_note";

// Learns from the corrections in one save (the handwriting learning loop):
// classifies each corrected segment with evaluateHandwritingCorrection,
// records a HandwritingExample for it, then recomputes the profile once.
// Enqueued by the review screen's PATCH (api/notes/[id]/route.ts) instead
// of running inline there - one AI call per correction, in sequence, made
// large saves take minutes. Note-level, no page_id; like index_note, a
// failure here only fails the job, never the note's pages - the saved text
// is already safe, only learning from it is affected.
const STAGE_EVALUATE_CORRECTIONS = "evaluate_corrections";

// Reads a note's linked Google Doc back in and stores it as the note's
// revised version when it was reworked there (google/docsSync.ts), then
// re-indexes the note if that changed. Queued for every linked note once at
// startup and, only when the Settings toggle "Check Google Docs in the
// background" is on, every DOC_SYNC_INTERVAL_MS. Otherwise Docs are read
// when it matters: opening the note, asking a question (google/docsRefresh.ts)
// or "Check Google Docs now". Note-level; like index_note, a failure only
// fails the job.
const STAGE_SYNC_GOOGLE_DOC = "sync_google_doc";

export interface PendingCorrection {
  segmentId: string;
  aiText: string;
  correctedText: string;
  originalConfidence: number;
}

interface EvaluateCorrectionsPayload {
  corrections: PendingCorrection[];
}

interface RasterizePdfPayload {
  pdfPath: string;
  pageIds: string[];
}

// Best-effort AI tag suggestion, shared by both the per-page and batch job
// runners below. Runs once per *note*, gated by hasAnyForNote so a later
// per-page retry doesn't silently re-add a tag the user removed (AC-9), and
// only once every page for the note has left 'uploaded'/'transcribing' - a
// suggestion made from one page out of several would be working from a
// fraction of the content. A failure here must not fail an otherwise-
// successful transcription.
async function maybeSuggestTags(noteId: string, provider: ReturnType<typeof getAIProvider>): Promise<void> {
  try {
    const allPages = notePagesRepo.listForNote(noteId);
    const stillWorking = allPages.some((p) => p.status === "uploaded" || p.status === "transcribing");
    if (stillWorking || noteTagsRepo.hasAnyForNote(noteId)) return;

    const transcriptionText = allPages
      .flatMap((p) => p.segmentsAi)
      .filter((s) => !s.crossedOut)
      .map((s) => s.text)
      .join(" ");
    if (!transcriptionText.trim()) return;

    const existingUserTags = tagsRepo.listAll().map((t) => t.name);
    const { tags } = await provider.generateTags({ transcription: transcriptionText, existingUserTags });
    const resolved = tags.map((t) => ({
      ...tagsRepo.findOrCreate(t.name, new Date().toISOString()),
      confidence: t.confidence,
    }));
    noteTagsRepo.setForNote(
      noteId,
      resolved.map((t) => ({ tagId: t.id, source: "ai" as const, confidence: t.confidence })),
      new Date().toISOString()
    );
  } catch (tagErr) {
    console.error("AI tag suggestion failed (non-fatal):", tagErr);
  }
}

// Sideways photos are turned upright (and rewritten) before transcription,
// so the AI's grid regions match the photo the review screen shows. Never
// blocks transcription: on failure the photo is transcribed as it is.
async function uprightBeforeTranscribing(imagePath: string, provider: ReturnType<typeof getAIProvider>): Promise<void> {
  try {
    if (await makeStoredPageUpright(imagePath, provider)) console.log(`Turned ${imagePath} upright.`);
  } catch (err) {
    console.error(`Checking which way up ${imagePath} is failed (non-fatal):`, err);
  }
}

// Runs the transcribe stage for one page: real work moved out of the upload/
// retry route handlers (which now just enqueue a job and return immediately)
// so both entry points share one implementation. Throws on failure - the
// caller (runOneJob below) is what records success/failure against the job
// row and flips that page (not the whole note) to 'error'.
async function runTranscribeJob(pageId: string): Promise<void> {
  const page = notePagesRepo.getById(pageId);
  if (!page) throw new Error(`Note page ${pageId} not found - it may have been deleted mid-job.`);
  // A page whose PDF failed to rasterize (rasterize_pdf's own failure path
  // above) stays 'error' with no image_path ever having been set - the
  // Retry button on that page must not be allowed to reach the AI provider
  // with no image to send it. This is the one case runTranscribeJob can
  // reach directly from a user action (retry) rather than only after
  // enqueueNoteTranscribeJob/enqueuePageTranscribeJob's own normal path, both
  // of which only ever enqueue this stage for a page that already has a real
  // image.
  if (!page.image_path) {
    throw new Error("This page's PDF couldn't be extracted. Try re-uploading that PDF.");
  }

  const provider = getAIProvider();
  await uprightBeforeTranscribing(page.image_path, provider);
  const result = await provider.transcribe({
    imagePath: page.image_path,
    handwritingContext: getHandwritingContext(),
    confidenceThreshold: CONFIDENCE_THRESHOLD,
  });
  // Measured before the page turns ready, so the review screen gets it with
  // the transcription (it stops polling once every page is ready).
  await measurePageWriting(pageId, page.image_path);
  const now = new Date().toISOString();
  notePagesRepo.setTranscribed(pageId, result.segments, now);

  // Only page 1 ever supplies the placeholder title (COALESCE-guarded, so a
  // user-set title is never touched) - matches the old single-page behavior
  // exactly for a one-page note, and reads naturally as "titled from the
  // start of the document" for a multi-page one.
  if (page.page_number === 1) {
    notesRepo.setPlaceholderTitle(page.note_id, derivePlaceholderTitle(result.segments), now);
  }

  notesRepo.recomputeStatus(page.note_id, now);
  await maybeSuggestTags(page.note_id, provider);
  enqueueIndexNote(page.note_id);
}

// Runs the batch-transcribe stage for one note: one provider call covering
// every page still pending (normally all of them - a batch job is only ever
// enqueued once, at upload, before any page could have been retried
// individually), then fans the per-page results back out to their own
// note_pages rows. Throws on failure - runOneJob below records that against
// every page still in flight (not just one), since a single request failure
// here means none of those pages got a result.
async function runBatchTranscribeJob(noteId: string): Promise<void> {
  const pages = notePagesRepo.listForNote(noteId);
  const pending = pages.filter((p) => p.status === "uploaded" || p.status === "transcribing");
  if (pending.length === 0) return; // nothing left for this job to do

  const provider = getAIProvider();
  for (const p of pending) await uprightBeforeTranscribing(p.image_path, provider);
  const result = await provider.transcribeBatch({
    pages: pending.map((p) => ({ pageId: p.id, imagePath: p.image_path })),
    handwritingContext: getHandwritingContext(),
    confidenceThreshold: CONFIDENCE_THRESHOLD,
  });

  for (const p of pending) await measurePageWriting(p.id, p.image_path);
  const now = new Date().toISOString();
  const byPageId = new Map(result.pages.map((p) => [p.pageId, p]));
  for (const page of pending) {
    const pageResult = byPageId.get(page.id);
    if (!pageResult) {
      throw new Error(`Batch transcription result missing an entry for page ${page.id}.`);
    }
    notePagesRepo.setTranscribed(page.id, pageResult.segments, now);
  }

  // Page 1 supplies the placeholder title, same rule as the per-page path.
  const firstPage = pending.find((p) => p.page_number === 1);
  const firstPageResult = firstPage && byPageId.get(firstPage.id);
  if (firstPageResult) {
    notesRepo.setPlaceholderTitle(noteId, derivePlaceholderTitle(firstPageResult.segments), now);
  }

  notesRepo.recomputeStatus(noteId, now);
  await maybeSuggestTags(noteId, provider);
  enqueueIndexNote(noteId);
}

// Once a note has no page left pending PDF rasterization (image_path still
// "" - see notePagesRepo's create/setImagePath comments), it's safe to kick
// off the batch transcribe job exactly like an images-only upload always
// has. Called after every rasterize_pdf job for a note finishes, success or
// failure - a failed page moves to 'error' (still image_path "", but no
// longer 'uploaded', so it no longer counts as "pending") rather than
// blocking the rest of the note forever. Safe to call more than once: it's
// only ever reached when the check just below is already false-turned-true
// for the first time, since the single-worker runner processes one
// rasterize_pdf job at a time (no two calls can race on the same note).
function maybeEnqueueTranscribeForNote(noteId: string): void {
  const stillPending = notePagesRepo
    .listForNote(noteId)
    .some((p) => p.status === "uploaded" && p.image_path === "");
  if (stillPending) return;
  enqueueNoteTranscribeJob(noteId);
}

// Runs the rasterize_pdf stage for one uploaded PDF: reads the raw bytes
// saved by the upload route, renders every page (the slow part - this is
// what moved off the request), writes each as a JPEG under public/uploads
// exactly like a photographed page, and points its placeholder note_pages
// row at the new file. Throws on failure - runOneJob below records that
// against the job and (since page_id is null for this stage) walks this
// job's own payload.pageIds to flag just those pages as errored, not the
// whole note.
async function runRasterizePdfJob(job: ProcessingJobRow): Promise<void> {
  if (!job.payload) throw new Error(`Job ${job.id} has no payload - cannot run stage "${job.stage}".`);
  const { pdfPath, pageIds } = JSON.parse(job.payload) as RasterizePdfPayload;

  // Dynamic import, deliberately - see the comment on this file's imports
  // above for why pdfPrep.ts (and the pdf-to-img/pdfjs-dist/@napi-rs/canvas
  // chain it pulls in) must not be a static top-level import in this file.
  const { rasterizePdfPages } = await import("./pdfPrep");
  const buffer = await readFile(pdfPath);
  const rendered = await rasterizePdfPages(buffer);
  if (rendered.length !== pageIds.length) {
    // Shouldn't happen - the upload route already read this same PDF's page
    // count via getPdfPageCount - but a mismatch here would otherwise
    // silently mis-assign pages, so fail loudly instead.
    throw new Error(
      `Rasterized ${rendered.length} page(s) but expected ${pageIds.length} for ${pdfPath}.`
    );
  }

  // Purged while rendering: nothing left to fill in, just drop the PDF.
  if (!notesRepo.getById(job.note_id)) {
    await unlink(pdfPath).catch(() => {});
    return;
  }

  const now = new Date().toISOString();
  for (let i = 0; i < pageIds.length; i++) {
    const relativePath = `uploads/${pageIds[i]}.jpg`;
    const absolutePath = path.join(process.cwd(), "public", relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, rendered[i]);
    notePagesRepo.setImagePath(pageIds[i], relativePath, now);
  }

  // Best-effort cleanup - the raw PDF has served its purpose once every page
  // is rendered. Not fatal if this fails (e.g. already gone); nothing reads
  // pdf-sources/ again after this job succeeds.
  await unlink(pdfPath).catch(() => {});

  maybeEnqueueTranscribeForNote(job.note_id);
}

// Runs the evaluate_corrections stage for one save. One correction's AI
// call failing doesn't stop the rest: it's logged and skipped (the text it
// came from is already saved either way). Throws only if every correction
// failed, so a wholly broken run (e.g. the API unreachable) still shows up
// as a failed job. Idempotent per correction (handwritingExamplesRepo.exists)
// so a run requeued after a crash doesn't record anything twice.
async function runEvaluateCorrectionsJob(job: ProcessingJobRow): Promise<void> {
  if (!job.payload) throw new Error(`Job ${job.id} has no payload - cannot run stage "${job.stage}".`);
  const { corrections } = JSON.parse(job.payload) as EvaluateCorrectionsPayload;

  const provider = getAIProvider();
  let recorded = 0;
  let failed = 0;
  let lastError: unknown = null;
  for (const c of corrections) {
    const key = { noteId: job.note_id, segmentId: c.segmentId, aiText: c.aiText, correctedText: c.correctedText };
    if (handwritingExamplesRepo.exists(key)) continue;
    try {
      const evaluation = await provider.evaluateHandwritingCorrection({
        aiText: c.aiText,
        correctedText: c.correctedText,
        originalConfidence: c.originalConfidence,
      });
      // The note may have been permanently deleted while this call was in
      // flight - its examples would cascade-delete anyway, and inserting one
      // now would fail its foreign key.
      if (!notesRepo.getById(job.note_id)) return;
      recordHandwritingCorrection({ ...key, originalConfidence: c.originalConfidence, evaluation });
      recorded++;
    } catch (err) {
      failed++;
      lastError = err;
      console.error(`Evaluating a correction for note ${job.note_id} failed (skipped):`, err);
    }
  }

  if (recorded > 0) updateHandwritingProfile();
  if (failed > 0 && recorded === 0) {
    const reason = lastError instanceof Error ? lastError.message : "unknown error";
    throw new Error(`All ${failed} correction evaluation(s) failed: ${reason}`);
  }
}

const STAGE_RUNNERS: Record<string, (job: ProcessingJobRow) => Promise<void>> = {
  [STAGE_TRANSCRIBE]: (job) => {
    if (!job.page_id) throw new Error(`Job ${job.id} has no page_id - cannot run stage "${job.stage}".`);
    return runTranscribeJob(job.page_id);
  },
  [STAGE_TRANSCRIBE_BATCH]: (job) => runBatchTranscribeJob(job.note_id),
  [STAGE_RASTERIZE_PDF]: runRasterizePdfJob,
  [STAGE_INDEX_NOTE]: async (job) => {
    await indexNote(job.note_id);
  },
  [STAGE_EVALUATE_CORRECTIONS]: runEvaluateCorrectionsJob,
  [STAGE_SYNC_GOOGLE_DOC]: async (job) => {
    try {
      const { needsReindex } = await syncRevisedFromGoogleDoc(job.note_id);
      if (needsReindex) enqueueIndexNote(job.note_id);
    } catch (err) {
      // Disconnected since this was queued - nothing to read, not a failure.
      if (err instanceof GoogleNotConnectedError) return;
      throw err;
    }
  },
};

// Skipped if a check for this note is already waiting.
export function enqueueGoogleDocSync(noteId: string): void {
  if (processingJobsRepo.hasQueued(noteId, STAGE_SYNC_GOOGLE_DOC)) return;
  processingJobsRepo.enqueue({
    id: randomUUID(),
    noteId,
    pageId: null,
    stage: STAGE_SYNC_GOOGLE_DOC,
    createdAt: new Date().toISOString(),
  });
}

// Queues a check of every linked Doc. A no-op when Google isn't connected.
function enqueueAllGoogleDocSyncs(): number {
  if (!isGoogleConnected()) return 0;
  const ids = notesRepo.listIdsWithGoogleDoc();
  for (const id of ids) enqueueGoogleDocSync(id);
  return ids.length;
}

// Called by the review screen's save (PATCH /api/notes/[id]) with every
// correction that save made - one job per save, not per correction.
export function enqueueEvaluateCorrections(noteId: string, corrections: PendingCorrection[]): void {
  const payload: EvaluateCorrectionsPayload = { corrections };
  processingJobsRepo.enqueue({
    id: randomUUID(),
    noteId,
    pageId: null,
    stage: STAGE_EVALUATE_CORRECTIONS,
    createdAt: new Date().toISOString(),
    payload: JSON.stringify(payload),
  });
}

// Safe to call on every save: skipped if an index job for this note is
// already waiting, since that job reads the note's content when it runs.
export function enqueueIndexNote(noteId: string): void {
  if (processingJobsRepo.hasQueued(noteId, STAGE_INDEX_NOTE)) return;
  processingJobsRepo.enqueue({
    id: randomUUID(),
    noteId,
    pageId: null,
    stage: STAGE_INDEX_NOTE,
    createdAt: new Date().toISOString(),
  });
}

// Kept for per-page retry (POST /api/notes/[id]/retry) - a single page,
// single-image transcribe() call, unaffected by the batching change above.
export function enqueuePageTranscribeJob(pageId: string, noteId: string): void {
  const now = new Date().toISOString();
  processingJobsRepo.enqueue({
    id: randomUUID(),
    noteId,
    pageId,
    stage: STAGE_TRANSCRIBE,
    createdAt: now,
  });
  notePagesRepo.setTranscribing(pageId, now);
  notesRepo.recomputeStatus(noteId, now);
}

// Used at upload time (POST /api/notes/upload), once per uploaded PDF file:
// enqueues the background rendering for that PDF's already-created
// placeholder pages (pageIds, in page order). Deliberately does NOT touch
// page/note status - placeholder pages stay 'uploaded' (their create()
// default) until they either get a real image (setImagePath, still
// 'uploaded') or fail (setError) - see runRasterizePdfJob/maybeEnqueueTranscribeForNote
// above for what happens once every page like this for the note is resolved.
export function enqueueRasterizePdfJob(noteId: string, pdfPath: string, pageIds: string[]): void {
  const now = new Date().toISOString();
  const payload: RasterizePdfPayload = { pdfPath, pageIds };
  processingJobsRepo.enqueue({
    id: randomUUID(),
    noteId,
    pageId: null,
    stage: STAGE_RASTERIZE_PDF,
    createdAt: now,
    payload: JSON.stringify(payload),
  });
}

// Used at upload time (POST /api/notes/upload): one job for the whole note,
// covering every page created so far, instead of one job per page.
//
// Only flips pages that are still 'uploaded' - at the original call site
// (upload, images only) that's every page, since none of them exist yet. But
// this is now also called after the *last* pending PDF page for a note
// finishes rasterizing (jobs.ts's maybeEnqueueTranscribeForNote), and by then
// a *different* page from the same note may already be 'error' (its own PDF
// failed to rasterize). That page must stay 'error', not get silently pulled
// back into 'transcribing' just because a sibling page's job happened to
// finish last - runBatchTranscribeJob's own `pending` filter already expects
// 'error' pages to be left alone, this is what makes that true.
export function enqueueNoteTranscribeJob(noteId: string): void {
  const now = new Date().toISOString();
  processingJobsRepo.enqueue({
    id: randomUUID(),
    noteId,
    pageId: null,
    stage: STAGE_TRANSCRIBE_BATCH,
    createdAt: now,
  });
  for (const page of notePagesRepo.listForNote(noteId)) {
    if (page.status === "uploaded") {
      notePagesRepo.setTranscribing(page.id, now);
    }
  }
  notesRepo.recomputeStatus(noteId, now);
}

// Claims and runs a single queued job, if one exists. Returns true if a job
// was found (regardless of whether it succeeded), so the runner loop can
// poll again immediately instead of waiting out a full idle tick.
async function runOneJob(): Promise<boolean> {
  const job = processingJobsRepo.claimNext(new Date().toISOString());
  if (!job) return false;

  const run = STAGE_RUNNERS[job.stage];
  try {
    if (!run) throw new Error(`Unknown processing job stage "${job.stage}".`);
    await run(job);
    processingJobsRepo.markSucceeded(job.id, new Date().toISOString());
  } catch (err) {
    const message = err instanceof Error ? err.message : "Processing failed.";
    const now = new Date().toISOString();
    processingJobsRepo.markFailed(job.id, message, now);
    if (job.stage === STAGE_INDEX_NOTE) {
      // Search-index failures (e.g. the embeddings API unreachable) never
      // touch the note's pages - the note is fine, only search is stale.
      // The next save re-triggers indexing, and startup re-checks every
      // note (findNotesNeedingIndex).
      console.error(`Search indexing failed for note ${job.note_id} (non-fatal):`, message);
      return true;
    }
    if (job.stage === STAGE_SYNC_GOOGLE_DOC) {
      // The note itself is untouched - only its revised version may be a
      // little out of date until the next check.
      console.error(`Reading the Google Doc for note ${job.note_id} failed (non-fatal):`, message);
      return true;
    }
    if (job.stage === STAGE_EVALUATE_CORRECTIONS) {
      // Same reasoning as index_note: the save already succeeded, so the
      // note's pages are fine. Only this round of handwriting learning is
      // missing; it doesn't block anything else.
      console.error(`Handwriting learning failed for note ${job.note_id} (non-fatal):`, message);
      return true;
    }
    if (job.stage === STAGE_RASTERIZE_PDF) {
      // Failure belongs to just this PDF's own pages, not the whole note -
      // other files in the same upload (images, or other PDFs) may already
      // be done or still pending, and shouldn't be dragged into 'error' by
      // this one file failing to render.
      const pageIds: string[] = job.payload ? (JSON.parse(job.payload) as RasterizePdfPayload).pageIds : [];
      for (const pageId of pageIds) {
        notePagesRepo.setError(pageId, message, now);
      }
      // These pages just left 'uploaded' (moved to 'error'), so they no
      // longer block the rest of the note's pages from proceeding to
      // transcription once nothing else is still pending.
      maybeEnqueueTranscribeForNote(job.note_id);
    } else if (job.page_id) {
      // Failure belongs to the one page that failed, not the whole note -
      // the other pages may have already succeeded or may still be
      // transcribing (per-page retry path).
      notePagesRepo.setError(job.page_id, message, now);
    } else {
      // Batch job: one failed request means none of its still-pending pages
      // got a result, so every one of them (not just "the first") moves to
      // 'error' with its own per-page Retry action.
      for (const page of notePagesRepo.listForNote(job.note_id)) {
        if (page.status === "uploaded" || page.status === "transcribing") {
          notePagesRepo.setError(page.id, message, now);
        }
      }
    }
    notesRepo.recomputeStatus(job.note_id, now);
  }
  return true;
}

// Where the writing sits on a page's photo, for placing close-up highlights
// (lib/writingExtent.ts, lib/textRegions.ts). Best-effort: a failure only
// means that page's close-ups fall back to the model's grid cells.
async function measurePageWriting(pageId: string, imagePath: string): Promise<void> {
  if (!imagePath) return;
  try {
    const raw = await readFile(path.join(process.cwd(), "public", imagePath));
    notePagesRepo.setWritingExtent(pageId, await measureWritingExtent(raw));
  } catch (err) {
    console.error(`Measuring the writing on page ${pageId} failed (non-fatal):`, err);
  }
}

// Startup backfill: measures every ready page that predates writing_extent
// (or whose photo changed), one at a time in the background (~0.2s each).
async function backfillWritingExtents(): Promise<void> {
  const pages = notePagesRepo.listNeedingWritingExtent();
  for (const p of pages) await measurePageWriting(p.id, p.image_path);
  if (pages.length > 0) console.log(`Measured the writing on ${pages.length} page photo(s).`);
}

let runnerStarted = false;

// Single in-process poller - one job at a time, checked every POLL_MS, plus
// an immediate re-check after a job runs so a burst of uploads doesn't each
// wait out a full idle interval. This is deliberately the "lightweight"
// half of the durable-jobs design: no separate worker process, no real
// queue broker - just a durable table (processing_jobs) so a crash mid-job
// leaves a recoverable row instead of losing the work silently, which is
// what the walking skeleton's original synchronous-upload had no way to
// avoid. Suits a single local user; would need a real queue (per
// 02-architecture.md §8) to scale beyond one process.
const POLL_MS = 1000;
const ORPHAN_AFTER_MS = 5 * 60 * 1000; // a 'running' job older than this is assumed crashed, not slow
// How often linked Google Docs are re-read for rework when background
// checks are switched on in Settings (off by default). The timer always
// runs; each tick reads the setting, so flipping it needs no restart.
const DOC_SYNC_INTERVAL_MS = 15 * 60 * 1000;

export function startJobRunner(): void {
  if (runnerStarted) return;
  runnerStarted = true;

  const requeued = processingJobsRepo.requeueOrphanedRunning(ORPHAN_AFTER_MS);
  if (requeued > 0) {
    console.log(`Requeued ${requeued} processing job(s) left 'running' by a previous process.`);
  }

  // Recompute the handwriting profile from the full correction history, so a
  // change to how corrections are learned applies to past corrections too
  // (not only after the next save). Cheap: pure computation over the rows.
  try {
    updateHandwritingProfile();
  } catch (err) {
    console.error("Handwriting profile refresh failed (non-fatal):", err);
  }

  void backfillWritingExtents().catch((err) =>
    console.error("Writing-extent backfill failed (non-fatal):", err)
  );

  // Raw PDFs no queued/running job needs any more (B3). Best-effort.
  try {
    sweepOrphanedPdfSources();
  } catch (err) {
    console.error("PDF source cleanup failed (non-fatal):", err);
  }

  // Search-index safety net: anything never indexed, edited while indexing
  // was failing, or embedded by a different model (e.g. VOYAGE_API_KEY just
  // added) gets queued now. Best-effort - a failure here mustn't stop the
  // runner from starting.
  try {
    const stale = findNotesNeedingIndex();
    for (const noteId of stale) enqueueIndexNote(noteId);
    if (stale.length > 0) console.log(`Queued search indexing for ${stale.length} note(s).`);
  } catch (err) {
    console.error("Search index startup check failed (non-fatal):", err);
  }

  // Rework done in Google Docs since the server last ran, then periodically
  // if background checks are on. Best-effort, same as the search check above.
  const queueDocSyncs = (reason: "startup" | "timer") => {
    try {
      if (reason === "timer" && !settingsRepo.getDocsBackgroundCheck()) return;
      const queued = enqueueAllGoogleDocSyncs();
      if (queued > 0) console.log(`Queued Google Docs checks for ${queued} note(s).`);
    } catch (err) {
      console.error("Queueing Google Docs checks failed (non-fatal):", err);
    }
  };
  queueDocSyncs("startup");
  setInterval(() => queueDocSyncs("timer"), DOC_SYNC_INTERVAL_MS);

  const tick = () => {
    runOneJob()
      .then((didWork) => setTimeout(tick, didWork ? 0 : POLL_MS))
      .catch((err) => {
        console.error("Job runner tick failed unexpectedly:", err);
        setTimeout(tick, POLL_MS);
      });
  };
  tick();
}
