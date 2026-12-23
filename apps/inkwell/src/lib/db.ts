import Database from "better-sqlite3";
import type { WritingExtent } from "./textRegions";
import { chapterFromText } from "./chapters";
import path from "path";
import fs from "fs";
import { randomUUID } from "crypto";
import type { TranscriptSegment } from "./ai/types";
import { CONFIDENCE_THRESHOLD } from "./config";

// SQLite for this phase, schema narrowed from the Phase 4 data-model doc to
// what a single-page, single-user walking skeleton needs. Field names and
// shapes intentionally mirror the full `notes` / `handwriting_examples` /
// `handwriting_profiles` tables in docs/inkwell/04-data-model.md so that a
// later move to Postgres is a swap of this file, not a rewrite of callers -
// see claude/08-walking-skeleton-scope.md.

const dataDir = path.join(process.cwd(), "data");
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, "inkwell.sqlite"));
db.pragma("journal_mode = WAL");
// SQLite doesn't enforce foreign keys unless told to per-connection - without
// this, the `ON DELETE CASCADE` below on handwriting_examples is silently a
// no-op and deleting a note would leave its examples orphaned.
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    title TEXT,
    image_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'uploaded', -- uploaded | transcribing | ready_for_review | reviewed | error
    error_message TEXT,
    segments_ai TEXT NOT NULL,      -- JSON TranscriptSegment[], immutable AI output (transcription_raw_ai)
    segments_current TEXT NOT NULL, -- JSON TranscriptSegment[] with edited text (authoritative transcription)
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Multi-page notes: a note is now a lightweight grouping row (title,
  -- aggregate status, folder/tags) and each page lives in note_pages, one
  -- row per uploaded image with its own transcription state - the "large/
  -- multi-page documents are processed page-by-page" design in
  -- 02-architecture.md §8. notes.image_path/segments_ai/segments_current
  -- above are now legacy columns, kept only so existing rows aren't broken;
  -- new code reads/writes exclusively through note_pages (see the one-time
  -- migration below) and notes.status becomes a derived aggregate
  -- (notesRepo.recomputeStatus) rather than something a page write sets
  -- directly.
  CREATE TABLE IF NOT EXISTS note_pages (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    page_number INTEGER NOT NULL,
    image_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'uploaded', -- uploaded | transcribing | ready_for_review | error
    error_message TEXT,
    segments_ai TEXT NOT NULL DEFAULT '[]',
    segments_current TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (note_id, page_number)
  );

  CREATE INDEX IF NOT EXISTS idx_note_pages_note ON note_pages (note_id, page_number);

  CREATE TABLE IF NOT EXISTS handwriting_examples (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    segment_id TEXT NOT NULL,
    ai_text TEXT NOT NULL,
    corrected_text TEXT NOT NULL,
    classification TEXT NOT NULL,
    learning_weight REAL NOT NULL,
    original_confidence REAL,
    created_at TEXT NOT NULL
  );

  -- Singleton row: single implicit user for this phase (no auth yet).
  CREATE TABLE IF NOT EXISTS handwriting_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL DEFAULT 1,
    vocabulary TEXT NOT NULL DEFAULT '[]',            -- JSON [{ term, frequency }]
    correction_patterns TEXT NOT NULL DEFAULT '[]',   -- JSON [{ fromPattern, toPattern, occurrences, lastConfirmedAt }]
    updated_at TEXT NOT NULL
  );

  -- Folders/tags, narrowed from 04-data-model.md: flat (no parent_folder_id
  -- nesting) and manual-only for folders (no AI folder-suggestion flow) -
  -- tags do get an AI-suggestion pass (generateTags), folders don't, per the
  -- scoping decision for this feature. No user_id on any of these - still
  -- single implicit user.
  CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    normalized_name TEXT,  -- lowercased/trimmed, for case-insensitive dedup - see the migration below for existing DBs
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL UNIQUE,  -- lowercased/trimmed, for AI/user dedup (FR-7.6)
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS note_tags (
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    confidence REAL,          -- null for user-added tags
    source TEXT NOT NULL,     -- 'user' | 'ai'
    created_at TEXT NOT NULL,
    PRIMARY KEY (note_id, tag_id)
  );

  -- Narrowed from 04-data-model.md's processing_jobs: one stage ('transcribe',
  -- which also runs the tag-suggestion step - see jobs.ts) rather than the
  -- full multi-stage pipeline, since analyze/summarize/etc. aren't built yet.
  -- Durable so a server restart mid-job leaves a recoverable row instead of
  -- silently losing the work (the walking-skeleton's original synchronous
  -- upload had no such state at all - see claude/09-walking-skeleton-architecture.md's
  -- "Synchronous upload" note).
  CREATE TABLE IF NOT EXISTS processing_jobs (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', -- 'queued' | 'running' | 'succeeded' | 'failed'
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
  );

  -- Narrowed further, matches note_pages: a note's transcribe stage is now
  -- job-per-page so pages can be transcribed independently/in parallel-ready
  -- fashion, per 02-architecture.md §8 ("parallelizable"). This runner still
  -- only runs one job at a time (see jobs.ts), so "parallelizable" here means
  -- "not blocked on each other," not "literally concurrent" - a real worker
  -- pool would be the change to make that literal.

  -- index: (status, created_at) for the runner's poll query.
  CREATE INDEX IF NOT EXISTS idx_processing_jobs_poll ON processing_jobs (status, created_at);

  -- Singleton row, same pattern as handwriting_profile: single implicit
  -- user, so there's exactly one Google account connection for the whole
  -- app rather than per-user rows. Holds OAuth tokens for the Google Docs
  -- export feature (see src/lib/google/). access_token/expires_at let
  -- getValidAccessToken() skip a refresh call when the cached token is
  -- still good; refresh_token is long-lived and is what actually gets a
  -- new access_token once it expires.
  CREATE TABLE IF NOT EXISTS google_auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    scope TEXT NOT NULL,
    connected_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- App preferences the writer changes on the Settings screen, as simple
  -- key/value pairs (values are JSON). A missing key means the default.
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Search index (RAG): each note's current transcription, split into
// passage-sized chunks (see searchIndex.ts's chunkNote), each with an
// embedding vector for "search by meaning" plus an FTS5 keyword index for
// "search by words". Rebuilt wholesale per note whenever its content
// changes - content_hash on note_index_state is how a no-op rebuild (same
// text, same embedding model) is skipped.
//
// Vectors are stored as raw Float32 BLOBs and compared by brute force in JS
// (search.ts) rather than through a vector extension: a personal notes
// library is thousands of chunks at most, which scans in milliseconds, and
// it keeps this app free of another platform-specific native module (see
// the node_modules/native-deps gotcha in 09-walking-skeleton-architecture).
// Growing into pgvector later means swapping searchIndexRepo, not callers.
db.exec(`
  CREATE TABLE IF NOT EXISTS note_chunks (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    page_number INTEGER NOT NULL,
    text TEXT NOT NULL,
    embedding BLOB NOT NULL,
    embedding_model TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_note_chunks_note ON note_chunks (note_id, chunk_index);

  CREATE TABLE IF NOT EXISTS note_index_state (
    note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
    content_hash TEXT NOT NULL,
    embedding_model TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  );

  -- Keyword side of hybrid search. Standalone (not external-content) FTS5
  -- table, kept in step with note_chunks by searchIndexRepo itself - FTS
  -- virtual tables don't take part in ON DELETE CASCADE, so notesRepo.delete
  -- clears a purged note's rows explicitly. porter = English stemming, so
  -- "blessing" also finds "blessings".
  CREATE VIRTUAL TABLE IF NOT EXISTS note_chunks_fts USING fts5(
    chunk_id UNINDEXED,
    note_id UNINDEXED,
    text,
    tokenize = 'porter unicode61 remove_diacritics 2'
  );
`);

// notes.folder_id was added after the original table shape shipped - ALTER
// TABLE ADD COLUMN, guarded so it's a no-op (not an error) on a database
// that already has it. `ON DELETE SET NULL` isn't expressible on an added
// column via ALTER TABLE in SQLite, so that behavior (a deleted folder
// clears folder_id rather than deleting the note - 04-data-model.md's
// "safety net, not the primary UX path") is enforced in foldersRepo.delete
// below instead of at the schema level.
const noteColumns = db.prepare(`PRAGMA table_info(notes)`).all() as { name: string }[];
if (!noteColumns.some((c) => c.name === "folder_id")) {
  db.exec(`ALTER TABLE notes ADD COLUMN folder_id TEXT REFERENCES folders(id)`);
}

// Google Docs export (src/lib/google/): a note that's been exported keeps
// the id/url of the Doc it was exported to, so a later re-export updates
// that same Doc in place (clear + rewrite its content) instead of minting a
// new one on every click - see docsExport.ts. Nullable: most notes are
// never exported.
if (!noteColumns.some((c) => c.name === "google_doc_id")) {
  db.exec(`ALTER TABLE notes ADD COLUMN google_doc_id TEXT`);
  db.exec(`ALTER TABLE notes ADD COLUMN google_doc_url TEXT`);
  db.exec(`ALTER TABLE notes ADD COLUMN google_doc_exported_at TEXT`);
}

// Rework in Google Docs (google/docsSync.ts). Once a note is exported, the
// Doc becomes where the writer reworks the draft, so Inkwell has to (a)
// never overwrite that work on a re-export and (b) read it back:
// - google_doc_export_hash: fingerprint of the text Inkwell last wrote into
//   the Doc. If the Doc's text no longer matches, someone edited it there.
// - revised_text / revised_synced_at: the Doc's current text when it differs
//   from what Inkwell exported - the note's reworked ("revised") version,
//   indexed for search and preferred over the draft when answering
//   questions. Null when the Doc hasn't been reworked.
if (!noteColumns.some((c) => c.name === "revised_text")) {
  db.exec(`ALTER TABLE notes ADD COLUMN google_doc_export_hash TEXT`);
  db.exec(`ALTER TABLE notes ADD COLUMN revised_text TEXT`);
  db.exec(`ALTER TABLE notes ADD COLUMN revised_synced_at TEXT`);
}

// note_chunks.source: 'draft' (the transcription) or 'revised' (the note's
// reworked Google Doc text). Existing rows are all drafts.
const chunkColumns = db.prepare(`PRAGMA table_info(note_chunks)`).all() as { name: string }[];
if (!chunkColumns.some((c) => c.name === "source")) {
  db.exec(`ALTER TABLE note_chunks ADD COLUMN source TEXT NOT NULL DEFAULT 'draft'`);
}

// processing_jobs.page_id was added when the transcribe stage moved from
// note-scoped to page-scoped (multi-page notes). Nullable so historical rows
// from before this change (already terminal - succeeded/failed long ago)
// don't need backfilling; every new job enqueued from here on always sets it.
const jobColumns = db.prepare(`PRAGMA table_info(processing_jobs)`).all() as { name: string }[];
if (!jobColumns.some((c) => c.name === "page_id")) {
  db.exec(`ALTER TABLE processing_jobs ADD COLUMN page_id TEXT REFERENCES note_pages(id)`);
}

// payload holds small stage-specific JSON that doesn't fit the note_id/
// page_id shape - added for STAGE_RASTERIZE_PDF (jobs.ts/pdfPrep.ts), whose
// job covers several note_pages rows at once (every page rendered from one
// uploaded PDF) and needs to remember which raw PDF file to read and which
// placeholder page rows to fill in, in order. Nullable/unused by every other
// stage.
if (!jobColumns.some((c) => c.name === "payload")) {
  db.exec(`ALTER TABLE processing_jobs ADD COLUMN payload TEXT`);
}

// title_source distinguishes "the placeholder titleGen.ts derived" from "the
// user actually typed/edited this" - the same ai/user distinction note_tags
// already carries for tags, extended to titles so the review screen can show
// the same "AI suggested this" visual language in both places (03-ux-screens.md's
// cross-screen note: one visual pattern, reused everywhere AI touches
// content). Defaults 'ai' since every note starts with either no title or a
// placeholder one.
if (!noteColumns.some((c) => c.name === "title_source")) {
  db.exec(`ALTER TABLE notes ADD COLUMN title_source TEXT NOT NULL DEFAULT 'ai'`);
}

// Soft delete: "Delete note" now sets deleted_at instead of removing the row,
// giving a Trash/undo grace period before anything is actually lost - real
// notebooks people care about are exactly the content where an accidental
// permanent delete does real damage. Permanent deletion (see notesRepo.delete
// and the /purge route) is a separate, explicit action taken from Trash.
if (!noteColumns.some((c) => c.name === "deleted_at")) {
  db.exec(`ALTER TABLE notes ADD COLUMN deleted_at TEXT`);
}

// folders.normalized_name was added after the original table shape shipped,
// to close a gap tags already avoided: nothing stopped creating "Recipes"
// and "recipes" as two distinct folders. Backfilled for any pre-existing
// rows, then a unique index enforces it going forward the same way tags'
// own normalized_name column does - see foldersRepo.create.
const folderColumns = db.prepare(`PRAGMA table_info(folders)`).all() as { name: string }[];
if (!folderColumns.some((c) => c.name === "normalized_name")) {
  db.exec(`ALTER TABLE folders ADD COLUMN normalized_name TEXT`);
  db.exec(`UPDATE folders SET normalized_name = LOWER(TRIM(name)) WHERE normalized_name IS NULL`);
}
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_normalized_name ON folders (normalized_name)`);
} catch {
  // A pre-existing DB that already has two folders differing only by case
  // (created before this migration existed) would fail to index - don't
  // block startup over it; foldersRepo.create's own findByNormalizedName
  // check still prevents new duplicates from this point on.
}

// Delete-original-image, independent of deleting the note itself
// (03-ux-screens.md §6: "two distinct choices, not one destructive button").
// image_removed marks that this page's source photo has been discarded from
// disk while its transcription is kept - the review screen renders an
// "Original no longer available" placeholder instead of the <img> for a page
// with this set (see rowToPage below).
const pageColumns = db.prepare(`PRAGMA table_info(note_pages)`).all() as { name: string }[];
if (!pageColumns.some((c) => c.name === "image_removed")) {
  db.exec(`ALTER TABLE note_pages ADD COLUMN image_removed INTEGER NOT NULL DEFAULT 0`);
}

// Delete-transcription-only, the mirror image of delete-original-image
// above: keep the photo, discard the transcribed text. Unlike
// image_removed (which just flags a file already unlinked from disk),
// there's no separate "real" copy to remove out of band, so
// notePagesRepo.setTranscriptionRemoved clears segments_ai/segments_current
// to '[]' itself (see below) - transcription_removed here only records that
// this happened, so the review screen can render a placeholder instead of
// an editor with nothing in it.
if (!pageColumns.some((c) => c.name === "transcription_removed")) {
  db.exec(`ALTER TABLE note_pages ADD COLUMN transcription_removed INTEGER NOT NULL DEFAULT 0`);
}

// chapter_number (2026-12-21): a note's place in its project (folder) on the
// Library's shelves. Filled once here from the title, or for an untitled
// note its first line; after that from the title when one is saved, or set
// by hand on the note page (lib/chapters.ts).
const noteColumnsForChapter = db.prepare(`PRAGMA table_info(notes)`).all() as { name: string }[];
if (!noteColumnsForChapter.some((c) => c.name === "chapter_number")) {
  db.exec(`ALTER TABLE notes ADD COLUMN chapter_number INTEGER`);
  const rows = db
    .prepare(
      `SELECT notes.id AS id, notes.title AS title,
              (SELECT segments_current FROM note_pages WHERE note_pages.note_id = notes.id
               ORDER BY page_number ASC LIMIT 1) AS first_page
       FROM notes`
    )
    .all() as { id: string; title: string | null; first_page: string | null }[];
  const set = db.prepare(`UPDATE notes SET chapter_number = ? WHERE id = ?`);
  for (const row of rows) {
    let firstLine: string | null = null;
    try {
      firstLine = (JSON.parse(row.first_page ?? "[]") as { text?: string }[])[0]?.text?.slice(0, 60) ?? null;
    } catch {
      firstLine = null;
    }
    const chapter = chapterFromText(row.title) ?? chapterFromText(firstLine);
    if (chapter !== null) set.run(chapter, row.id);
  }
}

// writing_extent (2026-12-21): JSON [top, bottom], where the handwriting
// starts and ends on this page's upright photo as fractions of its height
// (lib/writingExtent.ts). The review screen places each segment's close-up
// highlight by its position in the text within this span
// (lib/textRegions.ts). NULL until measured: after transcription, or by the
// startup backfill for older pages.
if (!pageColumns.some((c) => c.name === "writing_extent")) {
  db.exec(`ALTER TABLE note_pages ADD COLUMN writing_extent TEXT`);
}

// One-time backfill: any note that predates note_pages (created when a note
// was still one row = one page) gets a single page-1 row built from its own
// legacy image_path/segments_ai/segments_current/status/error_message
// columns. Guarded by "no existing note_pages row for this note" so it's a
// no-op on every run after the first. 'reviewed' has no page-level
// equivalent (review is a note-level concept now), so it maps to
// 'ready_for_review' - the content is there and was already looked at,
// which is exactly what that page status means.
const legacyNotes = db
  .prepare(
    `SELECT id, image_path, status, error_message, segments_ai, segments_current, created_at, updated_at
     FROM notes
     WHERE image_path IS NOT NULL AND image_path != ''
       AND NOT EXISTS (SELECT 1 FROM note_pages WHERE note_pages.note_id = notes.id)`
  )
  .all() as {
  id: string;
  image_path: string;
  status: string;
  error_message: string | null;
  segments_ai: string;
  segments_current: string;
  created_at: string;
  updated_at: string;
}[];
if (legacyNotes.length > 0) {
  const insertLegacyPage = db.prepare(
    `INSERT INTO note_pages (id, note_id, page_number, image_path, status, error_message, segments_ai, segments_current, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
  );
  const tx = db.transaction(() => {
    for (const n of legacyNotes) {
      insertLegacyPage.run(
        randomUUID(),
        n.id,
        n.image_path,
        n.status === "reviewed" ? "ready_for_review" : n.status,
        n.error_message,
        n.segments_ai,
        n.segments_current,
        n.created_at,
        n.updated_at
      );
    }
  });
  tx();
  console.log(`Migrated ${legacyNotes.length} pre-multi-page note(s) into note_pages.`);
}

export interface NoteRow {
  id: string;
  title: string | null;
  title_source: "ai" | "user";
  status: "uploaded" | "transcribing" | "ready_for_review" | "reviewed" | "error";
  error_message: string | null;
  folder_id: string | null;
  google_doc_id: string | null;
  google_doc_url: string | null;
  google_doc_exported_at: string | null;
  google_doc_export_hash: string | null;
  revised_text: string | null;
  revised_synced_at: string | null;
  deleted_at: string | null;
  chapter_number: number | null;
  created_at: string;
  updated_at: string;
}

export interface NoteTagView {
  id: string;
  name: string;
  source: "user" | "ai";
  confidence: number | null;
}

export interface NotePageRow {
  id: string;
  note_id: string;
  page_number: number;
  image_path: string;
  status: "uploaded" | "transcribing" | "ready_for_review" | "error";
  error_message: string | null;
  segments_ai: string;
  segments_current: string;
  image_removed: number;
  transcription_removed: number;
  writing_extent: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotePage
  extends Omit<
    NotePageRow,
    "segments_ai" | "segments_current" | "image_removed" | "transcription_removed" | "writing_extent"
  > {
  segmentsAi: TranscriptSegment[];
  segmentsCurrent: TranscriptSegment[];
  imageRemoved: boolean;
  transcriptionRemoved: boolean;
  writingExtent: WritingExtent | null;
}

function parseWritingExtent(json: string | null): WritingExtent | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number") ? [v[0], v[1]] : null;
  } catch {
    return null;
  }
}

// A note's own segmentsAi/segmentsCurrent are the concatenation of all its
// pages' segments, in page order - kept for callers (Library search/snippet,
// export) that just want "the whole note's text" and don't care that it may
// now span multiple images. `pages` is what the review UI actually renders.
export interface Note extends NoteRow {
  segmentsAi: TranscriptSegment[];
  segmentsCurrent: TranscriptSegment[];
  tags: NoteTagView[];
  pages: NotePage[];
}

// review-required is recomputed from each segment's stored raw confidence
// against the *current* CONFIDENCE_THRESHOLD every time a note is read,
// rather than trusting whatever was baked in at transcribe/retry time. This
// is what AC-5 actually requires: changing the threshold in config and
// re-rendering a previously-transcribed note must update its flags without
// re-transcribing. (A provider still sets an initial value on the way in;
// it's simply overwritten here.)
// startsNewBlock is absent from any note transcribed before it existed (it's
// stored as opaque JSON, not a SQL column, so there's no migration to run -
// old rows simply don't have the key). Defaulting a missing value to `false`
// for every segment but a page's first reproduces exactly how those notes
// rendered before this field was added (everything after the first segment
// flowed into one continuous block) - nothing shifts under an old note until
// its owner actually edits its structure.
function applyStartsNewBlockDefault(segments: TranscriptSegment[]): TranscriptSegment[] {
  return segments.map((s, i) => ({ ...s, startsNewBlock: s.startsNewBlock ?? i === 0 }));
}

function applyReviewRequired(segments: TranscriptSegment[]): TranscriptSegment[] {
  return applyStartsNewBlockDefault(segments).map((s) => ({
    ...s,
    reviewRequired: s.confidence < CONFIDENCE_THRESHOLD,
  }));
}

function getTagsForNote(noteId: string): NoteTagView[] {
  return db
    .prepare(
      `SELECT tags.id as id, tags.name as name, note_tags.source as source, note_tags.confidence as confidence
       FROM note_tags JOIN tags ON tags.id = note_tags.tag_id
       WHERE note_tags.note_id = ?
       ORDER BY tags.name ASC`
    )
    .all(noteId) as NoteTagView[];
}

function rowToPage(row: NotePageRow): NotePage {
  return {
    ...row,
    segmentsAi: applyReviewRequired(JSON.parse(row.segments_ai)),
    segmentsCurrent: applyReviewRequired(JSON.parse(row.segments_current)),
    imageRemoved: Boolean(row.image_removed),
    transcriptionRemoved: Boolean(row.transcription_removed),
    writingExtent: parseWritingExtent(row.writing_extent),
  };
}

function getPagesForNote(noteId: string): NotePage[] {
  const rows = db
    .prepare(`SELECT * FROM note_pages WHERE note_id = ? ORDER BY page_number ASC`)
    .all(noteId) as NotePageRow[];
  return rows.map(rowToPage);
}

function rowToNote(row: NoteRow): Note {
  const pages = getPagesForNote(row.id);
  return {
    ...row,
    segmentsAi: pages.flatMap((p) => p.segmentsAi),
    segmentsCurrent: pages.flatMap((p) => p.segmentsCurrent),
    tags: getTagsForNote(row.id),
    pages,
  };
}

// Aggregate status rules (see the note_pages comment on the schema above):
// once a note has been explicitly saved from the review screen it stays
// 'reviewed' regardless of what a later page retry does to an individual
// page's status - "reviewed" means "the user has looked at and saved this
// note," which doesn't stop being true just because they retry one flagged
// page afterward. Before that first save, the note's status tracks its
// pages: still working if any page is, all-failed only if every page is,
// otherwise reviewable (which covers both "every page succeeded" and "some
// succeeded, some failed" - the review screen shows per-page state either
// way, so a partial failure never blocks reviewing the pages that did work).
function computeAggregateStatus(
  pages: NotePage[],
  currentStatus: NoteRow["status"]
): NoteRow["status"] {
  if (currentStatus === "reviewed") return "reviewed";
  if (pages.length === 0) return "uploaded";
  if (pages.some((p) => p.status === "uploaded" || p.status === "transcribing")) return "transcribing";
  if (pages.every((p) => p.status === "error")) return "error";
  return "ready_for_review";
}

export const notesRepo = {
  // A title given at upload (the Capture screen's "Pompoms and Pirates
  // Chapter 24") is the user's own, so it's stored as such and the
  // transcription's placeholder title never replaces it.
  create(input: { id: string; title: string | null; createdAt: string }): void {
    db.prepare(
      `INSERT INTO notes (id, title, title_source, image_path, status, segments_ai, segments_current, created_at, updated_at)
       VALUES (?, ?, ?, '', 'uploaded', '[]', '[]', ?, ?)`
    ).run(input.id, input.title, input.title ? "user" : "ai", input.createdAt, input.createdAt);
  },

  // placeholderTitle is only ever applied via COALESCE, so a title the user
  // already set (or edited) is never clobbered by upload/retry - see
  // titleGen.ts. Only page 1 ever supplies one (see jobs.ts). The CASE
  // evaluates against the row's pre-update title, so title_source only ever
  // flips to 'ai' in the same statement that's actually applying the
  // placeholder (title was still null) - a note whose title a user already
  // set keeps whatever source it already had.
  setPlaceholderTitle(id: string, placeholderTitle: string | null, updatedAt: string): void {
    if (!placeholderTitle) return;
    db.prepare(
      `UPDATE notes
       SET title = COALESCE(title, ?),
           title_source = CASE WHEN title IS NULL THEN 'ai' ELSE title_source END,
           updated_at = ?
       WHERE id = ?`
    ).run(placeholderTitle, updatedAt, id);
  },

  // Page reordering (POST /api/notes/[id]/pages/reorder): the placeholder
  // title always comes from page 1, so when a different page becomes page 1
  // the title follows it - but only while it's still the automatic one
  // (title_source 'ai'). A title the user typed is never touched.
  replacePlaceholderTitle(id: string, placeholderTitle: string, updatedAt: string): void {
    db.prepare(
      `UPDATE notes SET title = ?, updated_at = ? WHERE id = ? AND title_source = 'ai'`
    ).run(placeholderTitle, updatedAt, id);
  },

  // Recomputes notes.status from its pages' current states (see
  // computeAggregateStatus above) and writes it if changed. Called after
  // every page-level state transition (enqueue/transcribed/error) so the
  // Library list's status column and the review screen's polling loop both
  // see an up-to-date aggregate without joining note_pages on every read.
  recomputeStatus(id: string, updatedAt: string): void {
    const row = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(id) as NoteRow | undefined;
    if (!row) return;
    const pages = getPagesForNote(id);
    const next = computeAggregateStatus(pages, row.status);
    if (next === row.status) return;
    db.prepare(`UPDATE notes SET status = ?, updated_at = ? WHERE id = ?`).run(next, updatedAt, id);
  },

  // titleChanged: whether this save's title differs from what was already
  // stored (computed by the caller, which has both values). Only then does
  // title_source flip to 'user' - saving without touching an AI-derived
  // title must not silently reclassify it as user-authored, or the
  // "AI suggested this" badge would disappear on the very first Save.
  setReviewed(id: string, title: string | null, updatedAt: string, titleChanged: boolean): void {
    if (titleChanged) {
      db.prepare(
        `UPDATE notes SET status = 'reviewed', title = ?, title_source = 'user', updated_at = ?
         WHERE id = ?`
      ).run(title, updatedAt, id);
    } else {
      db.prepare(`UPDATE notes SET status = 'reviewed', updated_at = ? WHERE id = ?`).run(
        updatedAt,
        id
      );
    }
  },

  setChapterNumber(id: string, chapter: number | null, updatedAt: string): void {
    db.prepare(`UPDATE notes SET chapter_number = ?, updated_at = ? WHERE id = ?`).run(chapter, updatedAt, id);
  },

  // folderId: null clears the folder (moves the note to "no folder").
  setFolder(id: string, folderId: string | null, updatedAt: string): void {
    db.prepare(`UPDATE notes SET folder_id = ?, updated_at = ? WHERE id = ?`).run(
      folderId,
      updatedAt,
      id
    );
  },

  getById(id: string): Note | undefined {
    const row = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(id) as NoteRow | undefined;
    return row ? rowToNote(row) : undefined;
  },

  // Records where a note's content was last exported to, so a later
  // export re-uses (updates) the same Google Doc instead of creating a
  // new one every time - see google/docsExport.ts.
  // exportHash fingerprints the exported text (see docsExport.ts) so a
  // later re-export can tell whether the Doc was edited since. Writing the
  // draft into the Doc also means it no longer holds a separate revised
  // version, so revised_text is cleared.
  setGoogleDocExport(id: string, docId: string, url: string, exportHash: string, updatedAt: string): void {
    db.prepare(
      `UPDATE notes SET google_doc_id = ?, google_doc_url = ?, google_doc_exported_at = ?,
         google_doc_export_hash = ?, revised_text = NULL, revised_synced_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(docId, url, updatedAt, exportHash, updatedAt, updatedAt, id);
  },

  // Records the note's revised text read back from its Google Doc (null =
  // the Doc still matches the export). Deliberately leaves updated_at alone:
  // a background check of the Doc isn't the note changing in Inkwell, and
  // shouldn't reorder the Library.
  setRevisedText(id: string, revisedText: string | null, syncedAt: string): void {
    db.prepare(`UPDATE notes SET revised_text = ?, revised_synced_at = ? WHERE id = ?`).run(
      revisedText,
      syncedAt,
      id
    );
  },

  // Non-trashed notes linked to a Google Doc - the ones to check for rework.
  listIdsWithGoogleDoc(): string[] {
    return (
      db
        .prepare(`SELECT id FROM notes WHERE google_doc_id IS NOT NULL AND deleted_at IS NULL`)
        .all() as { id: string }[]
    ).map((r) => r.id);
  },

  // Notes whose Doc holds a reworked version - their draft passages are
  // superseded when answering questions (search.ts).
  idsWithRevisedText(): Set<string> {
    return new Set(
      (db.prepare(`SELECT id FROM notes WHERE revised_text IS NOT NULL`).all() as { id: string }[]).map(
        (r) => r.id
      )
    );
  },

  // Permanently deletes the note row and (via ON DELETE CASCADE) its
  // handwriting_examples. Does not touch the uploaded image file - callers
  // are responsible for that, since this module doesn't otherwise deal in
  // filesystem paths. Only ever called from Trash's "Delete permanently"
  // action (see the /purge route) - the review screen's own "Delete note"
  // button calls softDelete below instead.
  delete(id: string): void {
    // FTS rows aren't covered by ON DELETE CASCADE (virtual table) - see the
    // note_chunks_fts comment above.
    db.prepare(`DELETE FROM note_chunks_fts WHERE note_id = ?`).run(id);
    db.prepare(`DELETE FROM notes WHERE id = ?`).run(id);
  },

  // Moves a note to Trash without touching any of its data - reversible via
  // restore() below, unlike delete() above. This is what "Delete note" in
  // the review screen actually does now (03-ux-screens.md's soft-delete
  // grace period).
  softDelete(id: string, updatedAt: string): void {
    db.prepare(`UPDATE notes SET deleted_at = ?, updated_at = ? WHERE id = ?`).run(
      updatedAt,
      updatedAt,
      id
    );
  },

  restore(id: string, updatedAt: string): void {
    db.prepare(`UPDATE notes SET deleted_at = NULL, updated_at = ? WHERE id = ?`).run(
      updatedAt,
      id
    );
  },

  // folderId: undefined = no filter (all notes), null = only unfiled notes,
  // a string = only notes in that folder. Ignored entirely in the "trash"
  // view - Trash is deliberately a flat list (folder membership isn't the
  // point once something's on its way out).
  listAll(query?: string, folderId?: string | null, view: "active" | "trash" = "active"): Note[] {
    const deletedCond = view === "trash" ? "deleted_at IS NOT NULL" : "deleted_at IS NULL";
    const rows =
      view === "trash"
        ? (db
            .prepare(`SELECT * FROM notes WHERE ${deletedCond} ORDER BY updated_at DESC`)
            .all() as NoteRow[])
        : folderId === undefined
          ? (db
              .prepare(`SELECT * FROM notes WHERE ${deletedCond} ORDER BY created_at DESC`)
              .all() as NoteRow[])
          : (db
              .prepare(
                `SELECT * FROM notes WHERE ${deletedCond} AND folder_id IS ? ORDER BY created_at DESC`
              )
              .all(folderId) as NoteRow[]);
    const notes = rows.map(rowToNote);
    if (!query) return notes;

    // Naive substring search over the current transcription text and title -
    // per claude/08-walking-skeleton-scope.md, hybrid/semantic search is
    // deferred; this just confirms notes are durably saved and retrievable.
    const q = query.toLowerCase();
    return notes.filter((n) => {
      const haystack = [
        n.title ?? "",
        ...n.segmentsCurrent.filter((s) => !s.crossedOut).map((s) => s.text),
        n.revised_text ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  },
};

export const notePagesRepo = {
  // imagePath: "" is a deliberate, valid value - it marks a placeholder page
  // created for a PDF page whose upload has been accepted (page count
  // validated) but not yet rasterized (see api/notes/upload/route.ts and
  // jobs.ts's rasterize_pdf stage). Kept as a sentinel rather than a nullable
  // column/new status value to avoid a bigger migration - every other status/
  // aggregate/polling rule already treats an empty-path 'uploaded' page
  // exactly like any other not-yet-finished page.
  create(input: { id: string; noteId: string; pageNumber: number; imagePath: string; createdAt: string }): void {
    db.prepare(
      `INSERT INTO note_pages (id, note_id, page_number, image_path, status, segments_ai, segments_current, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'uploaded', '[]', '[]', ?, ?)`
    ).run(input.id, input.noteId, input.pageNumber, input.imagePath, input.createdAt, input.createdAt);
  },

  listForNote(noteId: string): NotePage[] {
    return getPagesForNote(noteId);
  },

  getById(id: string): NotePage | undefined {
    const row = db.prepare(`SELECT * FROM note_pages WHERE id = ?`).get(id) as NotePageRow | undefined;
    return row ? rowToPage(row) : undefined;
  },

  // Mirrors notesRepo.setTranscribing's old role, now per-page: set the
  // moment this page's processing_jobs row starts running/queued, so the
  // review screen can show "transcribing this page" instead of the terminal
  // 'uploaded' state it would otherwise be stuck on while queued.
  setTranscribing(id: string, updatedAt: string): void {
    db.prepare(`UPDATE note_pages SET status = 'transcribing', updated_at = ? WHERE id = ?`).run(
      updatedAt,
      id
    );
  },

  setTranscribed(id: string, segments: TranscriptSegment[], updatedAt: string): void {
    const json = JSON.stringify(segments);
    db.prepare(
      `UPDATE note_pages SET status = 'ready_for_review', segments_ai = ?, segments_current = ?, updated_at = ?
       WHERE id = ?`
    ).run(json, json, updatedAt, id);
  },

  // Deliberately leaves updated_at alone: measuring the photo isn't an edit,
  // and the review screen uses updated_at to bust the photo's cache.
  setWritingExtent(id: string, extent: WritingExtent | null): void {
    db.prepare(`UPDATE note_pages SET writing_extent = ? WHERE id = ?`).run(
      extent ? JSON.stringify(extent) : null,
      id
    );
  },

  // Pages with a photo on disk that haven't been measured yet (startup
  // backfill in jobs.ts).
  listNeedingWritingExtent(): { id: string; image_path: string }[] {
    return db
      .prepare(
        `SELECT id, image_path FROM note_pages
         WHERE writing_extent IS NULL AND image_removed = 0 AND image_path != ''
           AND status = 'ready_for_review'`
      )
      .all() as { id: string; image_path: string }[];
  },

  setError(id: string, message: string, updatedAt: string): void {
    db.prepare(
      `UPDATE note_pages SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`
    ).run(message, updatedAt, id);
  },

  // Fills in a placeholder page's real image once it's been rasterized out of
  // its source PDF in the background (jobs.ts's rasterize_pdf stage) - see
  // create() below, which accepts imagePath: "" up front specifically so this
  // page has a row (and a known page_number/position) from the moment of
  // upload, before its actual image exists on disk. Deliberately leaves
  // `status` untouched ('uploaded'): the note-wide flip to 'transcribing'
  // happens once via enqueueNoteTranscribeJob, the same moment for every page
  // in the note (images and freshly-rasterized PDF pages alike) - see jobs.ts.
  // A new image invalidates the old measurement of where its writing is.
  setImagePath(id: string, imagePath: string, updatedAt: string): void {
    db.prepare(`UPDATE note_pages SET image_path = ?, writing_extent = NULL, updated_at = ? WHERE id = ?`).run(
      imagePath,
      updatedAt,
      id
    );
  },

  // Renumbers a note's pages to match pageIds' order (the caller has
  // checked it lists every page exactly once). A page's photo and text are
  // one row, so they always move together. Two passes because of the
  // UNIQUE (note_id, page_number) constraint: park every page on a negative
  // number first, then assign the final 1..N.
  reorder(noteId: string, pageIds: string[], updatedAt: string): void {
    const setNumber = db.prepare(
      `UPDATE note_pages SET page_number = ?, updated_at = ? WHERE id = ? AND note_id = ?`
    );
    db.transaction(() => {
      pageIds.forEach((id, i) => setNumber.run(-(i + 1), updatedAt, id, noteId));
      pageIds.forEach((id, i) => setNumber.run(i + 1, updatedAt, id, noteId));
      db.prepare(`UPDATE notes SET updated_at = ? WHERE id = ?`).run(updatedAt, noteId);
    })();
  },

  // Called on Save (PATCH /api/notes/[id]) with this page's corrected
  // segments - a page keeps whatever status it already had (usually
  // 'ready_for_review'; 'error' pages have nothing to save since the review
  // screen never renders editable content for them).
  setSegments(id: string, segments: TranscriptSegment[], updatedAt: string): void {
    db.prepare(`UPDATE note_pages SET segments_current = ?, updated_at = ? WHERE id = ?`).run(
      JSON.stringify(segments),
      updatedAt,
      id
    );
  },

  // "Delete original image only" (03-ux-screens.md §6) - the caller has
  // already removed the file from disk; this just flags it so the review
  // screen renders a placeholder instead of a broken <img>. Segments/
  // transcription are untouched.
  setImageRemoved(id: string, updatedAt: string): void {
    db.prepare(`UPDATE note_pages SET image_removed = 1, updated_at = ? WHERE id = ?`).run(
      updatedAt,
      id
    );
  },

  // "Delete transcription only" - the mirror of setImageRemoved above, kept
  // in the same "flag + leave everything else alone" shape: status is
  // untouched (still 'ready_for_review', same as an image-removed page), so
  // this never interacts with the note-wide aggregate-status/polling rules.
  // Unlike the image (a file the caller has already unlinked before calling
  // setImageRemoved), the transcription's only copy is these two columns,
  // so clearing them to '[]' here *is* the deletion - both segments_ai (the
  // immutable AI output) and segments_current (the edited version) are
  // wiped, not just segments_current, so no trace of the transcribed text
  // survives. A later Save is safe regardless: PATCH /api/notes/[id] maps
  // each edited segment against a fresh read of segments_ai and silently
  // drops any id it can't find there (see that route), so a stale client
  // still holding the old text in memory can't resurrect it by saving.
  setTranscriptionRemoved(id: string, updatedAt: string): void {
    db.prepare(
      `UPDATE note_pages
       SET transcription_removed = 1, segments_ai = '[]', segments_current = '[]', updated_at = ?
       WHERE id = ?`
    ).run(updatedAt, id);
  },
};

export interface FolderRow {
  id: string;
  name: string;
  normalized_name: string;
  created_at: string;
}

export const foldersRepo = {
  create(input: { id: string; name: string; createdAt: string }): void {
    db.prepare(
      `INSERT INTO folders (id, name, normalized_name, created_at) VALUES (?, ?, ?, ?)`
    ).run(input.id, input.name, input.name.trim().toLowerCase(), input.createdAt);
  },

  listAll(): FolderRow[] {
    return db.prepare(`SELECT * FROM folders ORDER BY name ASC`).all() as FolderRow[];
  },

  getById(id: string): FolderRow | undefined {
    return db.prepare(`SELECT * FROM folders WHERE id = ?`).get(id) as FolderRow | undefined;
  },

  // Case-insensitive dedup check (mirrors tagsRepo.findOrCreate's own
  // normalized-name lookup) - used by POST /api/folders to reject "Recipes"
  // when "recipes" already exists, with a clean 400 rather than a raw
  // UNIQUE-constraint 500 from the index above.
  findByNormalizedName(name: string): FolderRow | undefined {
    return db
      .prepare(`SELECT * FROM folders WHERE normalized_name = ?`)
      .get(name.trim().toLowerCase()) as FolderRow | undefined;
  },

  // Notes in this folder are reassigned to "no folder" first (04-data-model.md:
  // "the application layer [must] first reassign or null out notes.folder_id" -
  // deleting a folder must never delete the notes in it), then the folder row
  // itself is removed. Both statements run as one transaction so a crash
  // between them can't leave notes pointing at a folder_id that no longer
  // exists.
  delete(id: string): void {
    const tx = db.transaction((folderId: string) => {
      db.prepare(`UPDATE notes SET folder_id = NULL WHERE folder_id = ?`).run(folderId);
      db.prepare(`DELETE FROM folders WHERE id = ?`).run(folderId);
    });
    tx(id);
  },
};

function normalizeTagName(name: string): string {
  return name.trim().toLowerCase();
}

export const tagsRepo = {
  listAll(): { id: string; name: string }[] {
    return db.prepare(`SELECT id, name FROM tags ORDER BY name ASC`).all() as {
      id: string;
      name: string;
    }[];
  },

  // Case-insensitive find-or-create by normalized name (FR-7.6 / AC-9's
  // "reuse the existing tag rather than a near-duplicate being created"),
  // so "D&D" and "d&d" resolve to the same row and the first-ever spelling
  // wins for display.
  findOrCreate(name: string, createdAt: string): { id: string; name: string } {
    const normalized = normalizeTagName(name);
    const existing = db
      .prepare(`SELECT id, name FROM tags WHERE normalized_name = ?`)
      .get(normalized) as { id: string; name: string } | undefined;
    if (existing) return existing;

    const id = randomUUID();
    db.prepare(
      `INSERT INTO tags (id, name, normalized_name, created_at) VALUES (?, ?, ?, ?)`
    ).run(id, name.trim(), normalized, createdAt);
    return { id, name: name.trim() };
  },
};

export const noteTagsRepo = {
  // Replaces the note's full tag set. Used both for the AI's initial
  // suggestions (source: 'ai') at upload time and for the user's edits from
  // the review screen (source: 'user') - see notes/[id]/route.ts PATCH.
  // Replacing rather than diffing is deliberate and simple for this phase:
  // the review screen always saves the complete current tag list, the same
  // pattern as segments_current.
  setForNote(
    noteId: string,
    tags: { tagId: string; source: "user" | "ai"; confidence: number | null }[],
    createdAt: string
  ): void {
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM note_tags WHERE note_id = ?`).run(noteId);
      const insert = db.prepare(
        `INSERT INTO note_tags (note_id, tag_id, confidence, source, created_at)
         VALUES (@noteId, @tagId, @confidence, @source, @createdAt)`
      );
      for (const t of tags) {
        insert.run({
          noteId,
          tagId: t.tagId,
          confidence: t.confidence,
          source: t.source,
          createdAt,
        });
      }
    });
    tx();
  },

  // Whether this note has ever had any tags recorded - used to gate the
  // one-time AI tag suggestion the same way titleGen.ts gates the
  // placeholder title, so a later retry doesn't silently re-add a tag the
  // user deliberately removed (AC-9: "does not silently reappear").
  hasAnyForNote(noteId: string): boolean {
    const row = db.prepare(`SELECT 1 FROM note_tags WHERE note_id = ? LIMIT 1`).get(noteId);
    return Boolean(row);
  },
};

export const handwritingExamplesRepo = {
  // Used by jobs.ts's evaluate_corrections stage to stay idempotent: a job
  // requeued after a crash (requeueOrphanedRunning) re-runs its whole
  // payload, and any correction it had already recorded before the crash
  // must not be recorded a second time.
  exists(input: { noteId: string; segmentId: string; aiText: string; correctedText: string }): boolean {
    const row = db
      .prepare(
        `SELECT 1 FROM handwriting_examples
         WHERE note_id = ? AND segment_id = ? AND ai_text = ? AND corrected_text = ?
         LIMIT 1`
      )
      .get(input.noteId, input.segmentId, input.aiText, input.correctedText);
    return Boolean(row);
  },

  create(input: {
    id: string;
    noteId: string;
    segmentId: string;
    aiText: string;
    correctedText: string;
    classification: string;
    learningWeight: number;
    originalConfidence: number | null;
    createdAt: string;
  }): void {
    db.prepare(
      `INSERT INTO handwriting_examples
        (id, note_id, segment_id, ai_text, corrected_text, classification, learning_weight, original_confidence, created_at)
       VALUES (@id, @noteId, @segmentId, @aiText, @correctedText, @classification, @learningWeight, @originalConfidence, @createdAt)`
    ).run(input);
  },

  listAll(): {
    id: string;
    note_id: string;
    segment_id: string;
    ai_text: string;
    corrected_text: string;
    classification: string;
    learning_weight: number;
    original_confidence: number | null;
    created_at: string;
  }[] {
    return db.prepare(`SELECT * FROM handwriting_examples ORDER BY created_at ASC`).all() as ReturnType<
      typeof handwritingExamplesRepo.listAll
    >;
  },
};

export interface VocabularyEntry {
  term: string;
  frequency: number;
}

export interface CorrectionPattern {
  fromPattern: string;
  toPattern: string;
  occurrences: number;
  lastConfirmedAt: string;
}

export interface HandwritingProfileRow {
  version: number;
  vocabulary: VocabularyEntry[];
  correctionPatterns: CorrectionPattern[];
  updatedAt: string;
}

export const handwritingProfileRepo = {
  get(): HandwritingProfileRow {
    const row = db.prepare(`SELECT * FROM handwriting_profile WHERE id = 1`).get() as
      | {
          version: number;
          vocabulary: string;
          correction_patterns: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return { version: 0, vocabulary: [], correctionPatterns: [], updatedAt: "" };
    }
    return {
      version: row.version,
      vocabulary: JSON.parse(row.vocabulary),
      correctionPatterns: JSON.parse(row.correction_patterns),
      updatedAt: row.updated_at,
    };
  },

  upsert(profile: {
    vocabulary: VocabularyEntry[];
    correctionPatterns: CorrectionPattern[];
    updatedAt: string;
  }): void {
    db.prepare(
      `INSERT INTO handwriting_profile (id, version, vocabulary, correction_patterns, updated_at)
       VALUES (1, 1, @vocabulary, @correctionPatterns, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET
         version = version + 1,
         vocabulary = @vocabulary,
         correction_patterns = @correctionPatterns,
         updated_at = @updatedAt`
    ).run({
      vocabulary: JSON.stringify(profile.vocabulary),
      correctionPatterns: JSON.stringify(profile.correctionPatterns),
      updatedAt: profile.updatedAt,
    });
  },
};

export interface GoogleAuthRow {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  scope: string;
  connectedAt: string;
  updatedAt: string;
}

// Singleton, same shape as handwritingProfileRepo above - see the
// google_auth table comment for why. src/lib/google/oauth.ts is the only
// caller; nothing else in the app should read/write this table directly.
export const googleAuthRepo = {
  get(): GoogleAuthRow | undefined {
    const row = db.prepare(`SELECT * FROM google_auth WHERE id = 1`).get() as
      | {
          access_token: string;
          refresh_token: string;
          expires_at: string;
          scope: string;
          connected_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      accessToken: row.access_token,
      refreshToken: row.refresh_token,
      expiresAt: row.expires_at,
      scope: row.scope,
      connectedAt: row.connected_at,
      updatedAt: row.updated_at,
    };
  },

  // Called once at initial connect. refreshToken is only ever sent by
  // Google on the *first* consent (or when re-consenting with
  // prompt=consent, which oauth.ts always requests) - a bare token refresh
  // later only returns a new access_token, so updateAccessToken below never
  // touches refresh_token.
  upsert(input: { accessToken: string; refreshToken: string; expiresAt: string; scope: string; now: string }): void {
    db.prepare(
      `INSERT INTO google_auth (id, access_token, refresh_token, expires_at, scope, connected_at, updated_at)
       VALUES (1, @accessToken, @refreshToken, @expiresAt, @scope, @now, @now)
       ON CONFLICT(id) DO UPDATE SET
         access_token = @accessToken,
         refresh_token = @refreshToken,
         expires_at = @expiresAt,
         scope = @scope,
         updated_at = @now`
    ).run(input);
  },

  updateAccessToken(input: { accessToken: string; expiresAt: string; now: string }): void {
    db.prepare(
      `UPDATE google_auth SET access_token = ?, expires_at = ?, updated_at = ? WHERE id = 1`
    ).run(input.accessToken, input.expiresAt, input.now);
  },

  disconnect(): void {
    db.prepare(`DELETE FROM google_auth WHERE id = 1`).run();
  },
};

export interface ProcessingJobRow {
  id: string;
  note_id: string;
  page_id: string | null;
  stage: string;
  status: "queued" | "running" | "succeeded" | "failed";
  attempts: number;
  last_error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  payload: string | null;
}

// Settings screen preferences (app_settings). Typed getters/setters per
// setting rather than a generic bag, so every default lives here.
const DOCS_BACKGROUND_CHECK_KEY = "google_docs_background_check";

export const settingsRepo = {
  // Off by default: linked Docs are read when it matters (opening the note,
  // asking a question, "Check Google Docs now"), not on a clock.
  getDocsBackgroundCheck(): boolean {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(DOCS_BACKGROUND_CHECK_KEY) as
      | { value: string }
      | undefined;
    return row ? JSON.parse(row.value) === true : false;
  },

  setDocsBackgroundCheck(enabled: boolean, now: string): void {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(DOCS_BACKGROUND_CHECK_KEY, JSON.stringify(enabled), now);
  },
};

export const processingJobsRepo = {
  // pageId is nullable: a per-page job (STAGE_TRANSCRIBE, used for retry)
  // sets it, but a note-level batch job (STAGE_TRANSCRIBE_BATCH, jobs.ts)
  // covers every page of the note at once and has no single page_id to set -
  // its failure handling instead walks notePagesRepo.listForNote itself.
  // payload is likewise nullable/stage-specific - see the payload column
  // comment above (only STAGE_RASTERIZE_PDF uses it today).
  enqueue(input: {
    id: string;
    noteId: string;
    pageId: string | null;
    stage: string;
    createdAt: string;
    payload?: string | null;
  }): void {
    db.prepare(
      `INSERT INTO processing_jobs (id, note_id, page_id, stage, status, attempts, created_at, payload)
       VALUES (?, ?, ?, ?, 'queued', 0, ?, ?)`
    ).run(input.id, input.noteId, input.pageId, input.stage, input.createdAt, input.payload ?? null);
  },

  // Claims the oldest queued job atomically (single UPDATE...WHERE guarded by
  // status, not a separate SELECT-then-UPDATE) so two runner ticks can't both
  // pick up the same row - defensive even though this app only ever runs one
  // runner loop in one process today.
  claimNext(now: string): ProcessingJobRow | undefined {
    const next = db
      .prepare(`SELECT id FROM processing_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`)
      .get() as { id: string } | undefined;
    if (!next) return undefined;

    const result = db
      .prepare(
        `UPDATE processing_jobs SET status = 'running', started_at = ?, attempts = attempts + 1
         WHERE id = ? AND status = 'queued'`
      )
      .run(now, next.id);
    if (result.changes === 0) return undefined; // lost the race (or already claimed)

    return db.prepare(`SELECT * FROM processing_jobs WHERE id = ?`).get(next.id) as ProcessingJobRow;
  },

  // True if this note already has a job of this stage waiting to run -
  // lets callers that fire on every save (index_note) avoid piling up
  // duplicate work; the one queued job will see the latest content anyway.
  hasQueued(noteId: string, stage: string): boolean {
    return Boolean(
      db
        .prepare(`SELECT 1 FROM processing_jobs WHERE note_id = ? AND stage = ? AND status = 'queued' LIMIT 1`)
        .get(noteId, stage)
    );
  },

  // Payloads of this stage's jobs in the given statuses, optionally for one
  // note - used to find which data/pdf-sources files a rasterize_pdf job
  // still needs (pdfSourceCleanup.ts).
  listPayloads(stage: string, statuses: ProcessingJobRow["status"][], noteId?: string): string[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    const noteCond = noteId === undefined ? "" : " AND note_id = ?";
    const args: string[] = [stage, ...statuses, ...(noteId === undefined ? [] : [noteId])];
    return (
      db
        .prepare(
          `SELECT payload FROM processing_jobs
           WHERE stage = ? AND status IN (${placeholders})${noteCond} AND payload IS NOT NULL`
        )
        .all(...args) as { payload: string }[]
    ).map((r) => r.payload);
  },

  markSucceeded(id: string, finishedAt: string): void {
    db.prepare(`UPDATE processing_jobs SET status = 'succeeded', finished_at = ? WHERE id = ?`).run(
      finishedAt,
      id
    );
  },

  markFailed(id: string, error: string, finishedAt: string): void {
    db.prepare(
      `UPDATE processing_jobs SET status = 'failed', last_error = ?, finished_at = ? WHERE id = ?`
    ).run(error, finishedAt, id);
  },

  // Recovery for a runner that never comes back (process crash mid-job,
  // rather than a caught error) - a 'running' row past this age is assumed
  // orphaned and requeued, rather than left stuck forever. Called once at
  // runner startup (see jobs.ts), not on every tick.
  requeueOrphanedRunning(olderThanMs: number): number {
    const cutoff = new Date(Date.now() - olderThanMs).toISOString();
    const result = db
      .prepare(`UPDATE processing_jobs SET status = 'queued' WHERE status = 'running' AND started_at < ?`)
      .run(cutoff);
    return result.changes;
  },
};


export type ChunkSource = "draft" | "revised";

export interface ChunkForIndex {
  chunkIndex: number;
  pageNumber: number;
  source: ChunkSource;
  text: string;
  embedding: Float32Array;
}

export interface IndexedChunkRow {
  id: string;
  note_id: string;
  chunk_index: number;
  page_number: number;
  source: ChunkSource;
  text: string;
}

function toBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

function fromBlob(b: Buffer): Float32Array {
  // Copy into a fresh, aligned buffer - a Buffer slice from SQLite isn't
  // guaranteed 4-byte aligned, which Float32Array requires.
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
}

export const searchIndexRepo = {
  getState(noteId: string): { content_hash: string; embedding_model: string } | undefined {
    return db
      .prepare(`SELECT content_hash, embedding_model FROM note_index_state WHERE note_id = ?`)
      .get(noteId) as { content_hash: string; embedding_model: string } | undefined;
  },

  // Replaces a note's whole index (chunks, vectors, keyword rows, state) in
  // one transaction, so a search never sees a half-rebuilt note.
  replaceForNote(noteId: string, chunks: ChunkForIndex[], contentHash: string, model: string, now: string): void {
    const insertChunk = db.prepare(
      `INSERT INTO note_chunks (id, note_id, chunk_index, page_number, source, text, embedding, embedding_model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertFts = db.prepare(`INSERT INTO note_chunks_fts (chunk_id, note_id, text) VALUES (?, ?, ?)`);
    db.transaction(() => {
      db.prepare(`DELETE FROM note_chunks WHERE note_id = ?`).run(noteId);
      db.prepare(`DELETE FROM note_chunks_fts WHERE note_id = ?`).run(noteId);
      for (const c of chunks) {
        const id = randomUUID();
        insertChunk.run(id, noteId, c.chunkIndex, c.pageNumber, c.source, c.text, toBlob(c.embedding), model, now);
        insertFts.run(id, noteId, c.text);
      }
      db.prepare(
        `INSERT INTO note_index_state (note_id, content_hash, embedding_model, indexed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(note_id) DO UPDATE SET content_hash = excluded.content_hash,
           embedding_model = excluded.embedding_model, indexed_at = excluded.indexed_at`
      ).run(noteId, contentHash, model, now);
    })();
  },

  // Every chunk of every non-trashed note, with its vector - the input to
  // search.ts's brute-force similarity scan. Only chunks embedded by the
  // current model are returned (a model switch is mid-re-embed otherwise,
  // and cross-model vectors aren't comparable).
  listActiveVectors(model: string, folderId?: string | null): (IndexedChunkRow & { embedding: Float32Array })[] {
    const folderCond = folderId === undefined ? "" : "AND n.folder_id IS ?";
    const args: unknown[] = [model];
    if (folderId !== undefined) args.push(folderId);
    const rows = db
      .prepare(
        `SELECT c.id, c.note_id, c.chunk_index, c.page_number, c.source, c.text, c.embedding
         FROM note_chunks c JOIN notes n ON n.id = c.note_id
         WHERE n.deleted_at IS NULL AND c.embedding_model = ? ${folderCond}`
      )
      .all(...args) as (IndexedChunkRow & { embedding: Buffer })[];
    return rows.map((r) => ({ ...r, embedding: fromBlob(r.embedding) }));
  },

  // Keyword search over non-trashed notes' chunks, best first. `match` must
  // already be a safe FTS5 query string (see search.ts's toFtsQuery) - raw
  // user input can contain FTS syntax characters that throw.
  keywordSearch(
    match: string,
    limit: number,
    folderId?: string | null
  ): (IndexedChunkRow & { score: number })[] {
    const folderCond = folderId === undefined ? "" : "AND n.folder_id IS ?";
    const args: unknown[] = [match];
    if (folderId !== undefined) args.push(folderId);
    args.push(limit);
    return db
      .prepare(
        `SELECT c.id, c.note_id, c.chunk_index, c.page_number, c.source, c.text, bm25(note_chunks_fts) AS score
         FROM note_chunks_fts f
         JOIN note_chunks c ON c.id = f.chunk_id
         JOIN notes n ON n.id = c.note_id
         WHERE note_chunks_fts MATCH ? AND n.deleted_at IS NULL ${folderCond}
         ORDER BY score LIMIT ?`
      )
      .all(...args) as (IndexedChunkRow & { score: number })[];
  },
};

export default db;
