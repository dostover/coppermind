"use client";

import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState } from "react";
import { GRID_ROWS } from "@/lib/ai/gridConstants";
import type { SourceRegion, TranscriptSegment } from "@/lib/ai/types";
import type { FolderRow, NotePage, NoteTagView } from "@/lib/db";
import { StatusBadge } from "@/components/StatusBadge";
import { extractErrorMessage } from "@/lib/fetchError";
import { visibleText, withoutCrossedOut } from "@/lib/crossedOut";
import { regionsByText, type WritingExtent } from "@/lib/textRegions";

// How many extra lines of context to show above and below the focused line
// in the pop-out zoom's close-up (see verticalCrop() and popoutVisible
// below). 2026-09-16: this constant, and verticalCrop() itself, originally
// belonged to an in-page "zoom the review columns" feature (PRs #32-#34 -
// see git history to revive that approach if it's ever wanted again); this
// file dropped that approach in favor of the pop-out overlay below, but
// kept both, since the pop-out's close-up needs exactly the same "focused
// line plus N lines of context" crop.
const ZOOM_CONTEXT_LINES = 2;
// Close-up height bounds, in grid rows (see verticalCrop).
const ZOOM_MIN_ROWS = 1 + 2 * ZOOM_CONTEXT_LINES;
const ZOOM_MAX_ROWS = 6;

// Turns a segment's already-computed source region (see gridOverlay.ts's
// regionFromCells - this reuses the exact geometry the .region-highlight box
// already draws, so this needs no new AI call, no schema change, and no
// added per-transcription cost) into a vertical crop for the pop-out's
// close-up: the focused line plus ZOOM_CONTEXT_LINES lines of context above
// and below, expressed as a fraction of the photo's height ("line height" is
// approximated as one gridOverlay.ts grid row, GRID_ROWS - the grid was
// already sized so its rows roughly track handwriting lines).
//
// Deliberately never crops horizontally - full line width, every time - so
// a full-width line is never cut off at the edges. The pop-out's own width
// (see .zoom-popout in globals.css) is what actually makes the close-up
// look "zoomed": the cropped photo is rendered at up to 1100px wide,
// however narrow the original in-page column is, with no distortion since
// the <img> stays at width: 100%/height: auto throughout - only the crop
// window (via aspect-ratio + overflow: hidden on .zoom-popout-image-wrap)
// picks which band of the now much-larger image is visible.
function verticalCrop(region: SourceRegion | undefined): { lineFraction: number; offsetY: number } {
  if (!region) return { lineFraction: 1, offsetY: 0 };
  const [, y, , h] = region.bbox;
  const row = 1 / GRID_ROWS;
  // The segment's own rows plus a row of context above and below, between
  // ZOOM_MIN_ROWS and ZOOM_MAX_ROWS tall. Until 2026-11-21 this multiplied
  // the segment's height by 1 + 2 * ZOOM_CONTEXT_LINES: fine for one-row
  // segments, but segments now usually span two grid rows, which made the
  // "close-up" 83% of the page - taller than the screen, so only its top
  // part was visible.
  const lineFraction = Math.min(1, Math.max(ZOOM_MIN_ROWS * row, Math.min(h + 2 * row, ZOOM_MAX_ROWS * row)));
  const center = y + h / 2;
  const offsetY = Math.min(Math.max(center - lineFraction / 2, 0), 1 - lineFraction);
  return { lineFraction, offsetY };
}

// The page photo's URL. Versioned by the page's updatedAt because a sideways
// photo is rewritten upright in place when it's (re)transcribed
// (pageOrientation.ts) - same path, new picture - and the browser would
// otherwise keep showing the cached sideways one.
function photoUrl(page: { imagePath: string; updatedAt: string }): string {
  return `/${page.imagePath}?v=${encodeURIComponent(page.updatedAt)}`;
}

// New segment ids only ever need to be unique within this page's array -
// nothing server-side issues or coordinates them, since segments are stored
// as an opaque JSON array rather than SQL rows (see db.ts). crypto.randomUUID
// needs a secure context, which every browser treats localhost as, but a
// production deploy without TLS wouldn't count - the fallback below covers
// that rather than crashing the split/merge feature entirely.
function generateSegmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `seg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Every line renders the same way: as plain text, exactly as transcribed.
// The AI still labels lines with a structureType (heading, list item, ...),
// but the review screen deliberately ignores it (2026-09-30). Handwritten
// notes already carry their own markers in the text itself - "1.", "-",
// "†", "#" - so rendering headings bigger or wrapping lines in
// <ol>/<ul> added a second, conflicting layer on top ("1. 1. Cherish...",
// a bullet before "- What...", and <ol> renumbering "2 Receive" as "1.").
// Line breaks come only from startsNewBlock (see toLines below), and are
// edited word-processor style: Enter splits a line, Backspace at its start
// joins it to the one above.
interface Line {
  segments: TranscriptSegment[];
}

// Groups a page's flat segment list into lines: a new line starts whenever a
// segment has startsNewBlock set (or it's the very first segment on the
// page); otherwise it's a continuation of whatever line came before it,
// regardless of its own structureType - see TranscriptSegment.startsNewBlock's
// doc comment for why a continuation segment (e.g. a low-confidence word
// pulled out of the middle of a sentence) always belongs to the previous
// line rather than starting a new one just because it's a separate segment.
function toLines(segments: TranscriptSegment[]): Line[] {
  const lines: Line[] = [];
  segments.forEach((segment, i) => {
    const last = lines[lines.length - 1];
    if (i === 0 || segment.startsNewBlock || !last) {
      lines.push({ segments: [segment] });
    } else {
      last.segments.push(segment);
    }
  });
  return lines;
}

// Copy text (B2): one line's text as it would be pasted - crossed-out words
// left out (same rule as the saved note and exports, lib/crossedOut.ts), the
// rest joined with the single space every renderer already uses between
// segments of a line.
function lineText(segments: TranscriptSegment[]): string {
  return visibleText(segments).trim();
}

// The whole note as it would be pasted into Docs/Reedsy: every page in page
// order, one line of handwriting per line of text, pages separated by a
// blank line. Lines left empty by crossing-out are dropped rather than
// leaving stray blank lines.
function noteText(pages: { segments: TranscriptSegment[] }[]): string {
  return pages
    .map((p) =>
      toLines(withoutCrossedOut(p.segments))
        .map((line) => lineText(line.segments))
        .filter(Boolean)
        .join("\n")
    )
    .filter(Boolean)
    .join("\n\n");
}

// navigator.clipboard needs a secure context (localhost counts, a plain-http
// LAN address doesn't) - the hidden-textarea fallback covers the latter.
async function writeClipboard(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fall through to the legacy path
    }
  }
  const el = document.createElement("textarea");
  el.value = text;
  el.setAttribute("readonly", "");
  el.style.position = "fixed";
  el.style.opacity = "0";
  document.body.appendChild(el);
  el.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(el);
  if (!ok) throw new Error("Couldn't copy to the clipboard.");
}

interface Props {
  noteId: string;
  pages: NotePage[];
  initialTitle: string | null;
  initialTitleSource: "ai" | "user";
  initialFolderId: string | null;
  initialChapterNumber: number | null;
  initialTags: NoteTagView[];
  allFolders: FolderRow[];
  allTagNames: string[];
  googleConfigured: boolean;
  googleConnected: boolean;
  initialGoogleDocUrl: string | null;
  // The note's reworked version read back from its Google Doc, if any (see
  // google/docsSync.ts). Shown read-only - the Doc is where it's edited.
  initialRevisedText: string | null;
  initialRevisedSyncedAt: string | null;
}

// Multi-page notes: each page transcribes independently (see jobs.ts), so
// this component tracks per-page state - status, error, and editable
// segments - rather than one flat segment list for the whole note. A page's
// local segments come from the server exactly once, the moment that page's
// status first reaches 'ready_for_review' (seededPagesRef below); after
// that, polling refreshes never touch it again, so in-progress edits on an
// already-ready page are never clobbered by a later page's job finishing.
interface PageState {
  id: string;
  pageNumber: number;
  imagePath: string;
  status: NotePage["status"];
  errorMessage: string | null;
  segments: TranscriptSegment[];
  imageRemoved: boolean;
  transcriptionRemoved: boolean;
  writingExtent: WritingExtent | null;
  // The moment this page last flipped status (set by notePagesRepo.setTranscribing/
  // setTranscribed/setError - see jobs.ts) - used purely to show "how long
  // has this been running" while status is 'uploaded'/'transcribing' (see
  // formatElapsed below). Not a precise job-start time for a retried page
  // that sat 'uploaded' for a while first, but close enough for a rough
  // elapsed readout, and it costs nothing extra: every NotePage already
  // carries this column.
  updatedAt: string;
}

function toPageState(p: NotePage): PageState {
  return {
    id: p.id,
    pageNumber: p.page_number,
    imagePath: p.image_path,
    status: p.status,
    errorMessage: p.error_message,
    // Only a ready page has anything meaningful to edit; other statuses
    // render no editor at all, so an empty array here is never shown.
    segments: p.status === "ready_for_review" ? p.segmentsCurrent : [],
    imageRemoved: p.imageRemoved,
    transcriptionRemoved: p.transcriptionRemoved,
    writingExtent: p.writingExtent,
    updatedAt: p.updated_at,
  };
}

// Where a segment sits on its page's photo. Placed by its position in the
// page's current text when the photo's writing has been measured (see
// lib/textRegions.ts for why); otherwise the model's grid-cell region.
function segmentRegion(page: PageState | undefined, segmentId: string | null): SourceRegion | undefined {
  if (!page || !segmentId) return undefined;
  const byText = regionsByText(page.segments, page.writingExtent).get(segmentId);
  return byText ?? page.segments.find((s) => s.id === segmentId)?.sourceRegion;
}

// "12s" / "1m 05s" - deliberately coarse (whole seconds, no fractional/ms
// precision) since it's driven by useNow's 1s tick below, not a true
// stopwatch.
function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
}

// A ticking clock for the "Xs so far" elapsed-time readout. First attempt
// was useSyncExternalStore with Date.now() as the snapshot getter - that's a
// documented footgun, not a working pattern: useSyncExternalStore requires
// getSnapshot to return the *same* value across repeated calls until the
// store actually changes and notifies its subscribers, but Date.now() never
// returns the same value twice. React interprets that as "the snapshot is
// still changing" and re-renders immediately to check again - forever,
// synchronously, in the same tick. That surfaced as a real "Maximum update
// depth exceeded" crash (caught by testing this against a page stuck in
// 'transcribing'), not merely a lint complaint.
//
// This plain useState + useEffect version is the standard, React-docs-
// sanctioned pattern for "render a value only the client can know, safely
// across hydration": start at a fixed placeholder (null) that renders
// identically on the server and on the client's first (pre-hydration) pass,
// then read the real clock inside an effect, which by definition only runs
// after hydration completes - avoiding the mismatch that a naive
// `useState(() => Date.now())` initializer causes (that one runs during SSR
// too, producing a different timestamp than the client's hydration pass -
// also caught by testing, before this hook existed). The lint rule that
// generically discourages setState-in-effect doesn't have a better
// alternative for this specific case; disabled with this comment as the
// justification, same as the codebase's other documented exceptions (e.g.
// handleImageLoad's own guarded setState above).
// `active` gates the interval so it only runs while at least one page is
// actually uploaded/transcribing - no reason to keep ticking (and
// re-rendering) once everything's done.
function useNow(active: boolean): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- see this hook's own comment above
    setNow(Date.now());
  }, []);
  useEffect(() => {
    if (!active) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [active]);
  return now;
}

export function ReviewEditor({
  noteId,
  pages,
  initialTitle,
  initialTitleSource,
  initialFolderId,
  initialChapterNumber,
  initialTags,
  allFolders,
  allTagNames,
  googleConfigured,
  googleConnected,
  initialGoogleDocUrl,
  initialRevisedText,
  initialRevisedSyncedAt,
}: Props) {
  const router = useRouter();
  const [title, setTitle] = useState(initialTitle ?? "");
  // The automatic title currently on offer (null once it's the user's own).
  // State rather than initialTitle alone because reordering pages can swap
  // in a new automatic title from the new page 1.
  const [aiTitle, setAiTitle] = useState<string | null>(
    initialTitleSource === "ai" ? (initialTitle ?? "") : null
  );
  const [reorderingPages, setReorderingPages] = useState(false);
  const [addingPages, setAddingPages] = useState(false);
  const [addPagesError, setAddPagesError] = useState<string | null>(null);
  const addPagesInputRef = useRef<HTMLInputElement | null>(null);
  const [exportingToGoogle, setExportingToGoogle] = useState(false);
  const [googleDocUrl, setGoogleDocUrl] = useState(initialGoogleDocUrl);
  const [googleExportError, setGoogleExportError] = useState<string | null>(null);
  // Set when a re-export was refused because the Doc was edited in Google
  // Docs - shows the "open it / export a separate copy" choice.
  const [googleDocChanged, setGoogleDocChanged] = useState(false);
  const [googleCopyUrl, setGoogleCopyUrl] = useState<string | null>(null);
  const [revisedText, setRevisedText] = useState(initialRevisedText);
  const [revisedSyncedAt, setRevisedSyncedAt] = useState(initialRevisedSyncedAt);
  const [syncingFromGoogle, setSyncingFromGoogle] = useState(false);
  const [googleSyncError, setGoogleSyncError] = useState<string | null>(null);
  const [pageStates, setPageStates] = useState<PageState[]>(() => pages.map(toPageState));
  const [folderId, setFolderId] = useState<string | null>(initialFolderId);
  // Place on the project's shelf. Kept as typed text; only sent when the
  // user changed it, so an untouched note can still pick its chapter up
  // from a newly saved title (see the PATCH route).
  const [chapterInput, setChapterInput] = useState(initialChapterNumber === null ? "" : String(initialChapterNumber));
  const chapterTrimmed = chapterInput.trim();
  const chapterValue: number | null | "invalid" =
    chapterTrimmed === ""
      ? null
      : /^prologue$/i.test(chapterTrimmed)
        ? 0
        : /^\d{1,3}$/.test(chapterTrimmed)
          ? Number(chapterTrimmed)
          : "invalid";
  const [tags, setTags] = useState(initialTags);
  const [tagInput, setTagInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [retryingPageIds, setRetryingPageIds] = useState<Set<string>>(new Set());
  const [deletingImagePageIds, setDeletingImagePageIds] = useState<Set<string>>(new Set());
  const [deletingTranscriptionPageIds, setDeletingTranscriptionPageIds] = useState<Set<string>>(
    new Set()
  );
  const [deleting, setDeleting] = useState(false);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Which segment's source handwriting to highlight on the page image -
  // whatever segment textarea currently has focus, cleared on blur. See
  // src/lib/ai/gridOverlay.ts for how sourceRegion is derived.
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);
  // Segments the AI marked crossed out that the writer has since un-struck
  // with the "keep" toggle - remembered so the toggle stays on them (as
  // "strike", to undo) instead of disappearing once they read as normal text.
  const [unstruckIds, setUnstruckIds] = useState<Set<string>>(new Set());
  // "Copied" toast (B2) - transient, fixed to the viewport so it's visible
  // whether the copy came from the bottom-of-page button or a line far up.
  const [copyToast, setCopyToast] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const copyToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyToastTimer.current) clearTimeout(copyToastTimer.current);
  }, []);
  async function copyToClipboard(text: string, what: string) {
    try {
      await writeClipboard(text);
      setCopyToast({ kind: "success", text: `Copied ${what}` });
    } catch (err) {
      setCopyToast({ kind: "error", text: err instanceof Error ? err.message : "Couldn't copy." });
    }
    if (copyToastTimer.current) clearTimeout(copyToastTimer.current);
    copyToastTimer.current = setTimeout(() => setCopyToast(null), 2500);
  }
  function handleCopyNote() {
    const readyPages = pageStates.filter((p) => p.status === "ready_for_review" && !p.transcriptionRemoved);
    void copyToClipboard(noteText(readyPages), "note text");
  }

  function handleSegmentFocus(segmentId: string) {
    setActiveSegmentId(segmentId);
  }
  function handleSegmentBlur() {
    setActiveSegmentId(null);
  }

  // Pop-out zoom trigger, 2026-11-07: double-click moved to a magnifier
  // button. Double-click is the browser's own "select this word" gesture in
  // a text field, and opening the close-up on it kept getting in the way of
  // editing. The button (see renderLineSegments) shows only beside the
  // segment being edited, so double-click goes back to selecting words.
  // Earlier history below.
  //
  // Pop-out zoom (2026-09-16, replacing the in-page zoom-on-focus this
  // screen previously used - "I don't think this is quite what I want").
  // Originally opened on plain focus, same as the highlight above - but
  // that meant *every* click into a segment opened it, with no way to just
  // click in to edit (2026-09-16 follow-up bug report). A double-click is
  // now its own, deliberate trigger, independent of activeSegmentId/focus
  // entirely: a single click only ever places the cursor and edits, same
  // as any plain text field, and this only opens on the second click of a
  // double-click. Because a plain click can no longer open it, this is a
  // real modal again (backdrop/click-anywhere-closes, see the JSX below) -
  // it doesn't need the earlier pointer-events: none workaround that let
  // clicks fall through to the text underneath, since there's no longer
  // any everyday click for it to conflict with.
  const [popoutSegmentId, setPopoutSegmentId] = useState<string | null>(null);
  function openPopout(segmentId: string) {
    setPopoutSegmentId(segmentId);
  }

  // The zoom-on-focus crop (see verticalCrop() above) needs to shrink each
  // page's image wrapper to a fraction of its normal height without
  // distorting it - which needs the photo's own natural aspect ratio, not
  // just its on-screen rendered size. Captured once per page from the <img>
  // itself the moment it finishes loading.
  const [imgAspects, setImgAspects] = useState<Record<string, number>>({});
  function handleImageLoad(pageId: string, el: HTMLImageElement) {
    if (!el.naturalWidth || !el.naturalHeight) return;
    const aspect = el.naturalWidth / el.naturalHeight;
    // Bail out (return the *same* prev object) once this page's aspect is
    // already recorded. The <img>'s ref callback below runs on every render
    // (it's an inline arrow function, so React treats it as a new ref each
    // time), not just on first mount - without this guard, each render's
    // call would set a *new* object into state, which is itself a change
    // that triggers another render, which calls the new ref again... an
    // infinite loop (surfaced as React error #185, "Maximum update depth
    // exceeded") rather than the intended "record it once" behavior.
    setImgAspects((prev) => (prev[pageId] === aspect ? prev : { ...prev, [pageId]: aspect }));
  }

  // Escape also dismisses the pop-out, alongside the click-anywhere/close
  // button handling in the JSX below - a real listener (not a JSX
  // onKeyDown) since the pop-out itself holds no focus for a key event to
  // land on; the focused element stays whichever segment textarea opened
  // it (the magnifier button keeps focus there - see renderLineSegments), wherever that is in
  // the DOM.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setPopoutSegmentId(null);
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const popoutPage = pageStates.find((p) => p.segments.some((s) => s.id === popoutSegmentId));
  const popoutRegion = segmentRegion(popoutPage, popoutSegmentId);
  const popoutAspect = popoutPage ? imgAspects[popoutPage.id] : undefined;
  const popoutVisible = Boolean(
    popoutPage && popoutRegion && popoutAspect && !popoutPage.imageRemoved && popoutPage.imagePath
  );
  const popoutCrop = popoutVisible ? verticalCrop(popoutRegion) : { lineFraction: 1, offsetY: 0 };

  // AI-trust visual language (03-ux-screens.md's cross-screen note), extended
  // from tags to the title: shows the same "AI suggested this" badge only
  // while the title is both server-recorded as AI-derived AND still exactly
  // what's on screen - the instant the user types something different, this
  // goes false immediately (same "the flag clears the moment you edit"
  // feedback the transcription segments already give), well before Save.
  const titleIsAiSuggested = aiTitle !== null && title.trim() === aiTitle.trim();

  // Segments render as <textarea> rather than <input> so long text can wrap
  // onto multiple visual lines instead of forcing horizontal scrolling. The
  // mock provider's segments are word/phrase-granular (see mockProvider.ts),
  // so this rarely mattered before, but the real ClaudeAIProvider often
  // returns a whole confident sentence as one segment - and a plain <input>
  // can never wrap its text internally, it just grows wider or overflows.
  // A <textarea> wraps naturally given a width, so it just needs its height
  // kept in sync with its (possibly multi-line) content - this measures and
  // sets that height directly on the element rather than through React
  // state, since it's pure presentation with no effect on the segment's
  // actual text.
  function autoGrow(el: HTMLTextAreaElement | null) {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  const anyPageWorking = pageStates.some((p) => p.status === "uploaded" || p.status === "transcribing");
  const hasAnyReadyPage = pageStates.some((p) => p.status === "ready_for_review");
  // "Settled" = no longer waiting on a job, whichever way it landed - a page
  // that errored out is done occupying the queue just as much as one that
  // came back ready. Real progress (not a guess): pages don't all reach
  // 'ready_for_review'/'error' at once unless every page shares one batch
  // job (the common upload-time case) - a PDF's pages can finish rasterizing
  // at different times, and a per-page Retry runs independently of its
  // siblings, so this count can (and does) climb one page at a time in those
  // cases.
  const settledPageCount = pageStates.filter(
    (p) => p.status === "ready_for_review" || p.status === "error"
  ).length;
  const allSegments = pageStates.flatMap((p) => p.segments);
  const flaggedCount = allSegments.filter((s) => s.reviewRequired).length;
  const crossedOutCount = allSegments.filter((s) => s.crossedOut).length;

  // Writer's-desk layout (2026-12-20): Review edits against the photos, Read
  // shows the note as plain prose, Docs shows the reworked Google Docs text.
  // Switching views never touches the edits - they live in pageStates.
  const [view, setView] = useState<"review" | "read" | "docs">("review");
  // A tab switch starts the new view at the top, not wherever the last one
  // was scrolled to.
  function showView(next: "review" | "read" | "docs") {
    setView(next);
    window.scrollTo({ top: 0 });
  }
  const currentFolder = folderId ? allFolders.find((f) => f.id === folderId) : undefined;

  // The header's and each page's "..." menus are <details> elements: close
  // one after an item is picked, and close any open one on a click elsewhere.
  function closeMenu(e: React.MouseEvent<HTMLElement>) {
    (e.currentTarget.closest("details") as HTMLDetailsElement | null)?.removeAttribute("open");
  }
  useEffect(() => {
    function handleOutsideClick(e: MouseEvent) {
      document.querySelectorAll<HTMLDetailsElement>("details.menu[open]").forEach((d) => {
        if (!d.contains(e.target as Node)) d.removeAttribute("open");
      });
    }
    document.addEventListener("click", handleOutsideClick);
    return () => document.removeEventListener("click", handleOutsideClick);
  }, []);

  // Per-page "seed once" sync: a page whose local status isn't yet
  // 'ready_for_review' adopts whatever the latest data says (still working,
  // now ready, or now errored). The moment a page reaches 'ready_for_review'
  // locally, it's marked seeded and future syncs stop touching it, so a
  // later poll (from some *other* page still working) can never overwrite
  // edits already in progress on this one.
  //
  // The set-membership check/update used to live *inside* the setPageStates
  // updater below (mutating seededPagesRef.current as a side effect of
  // computing the next state). That's an impure updater, and it broke
  // exactly the way impure updaters do: React (in development) invokes a
  // state updater function twice to surface exactly this kind of bug - once
  // to check, once for real - and reuses whichever call ran last. The first
  // call's mutation marked the page "already seeded" *before* the second,
  // official call ran, so the second call saw nothing left to do and handed
  // back the untouched previous state. The visible symptom: the network
  // request came back with "ready_for_review", the updater clearly received
  // it (confirmed by logging), and the screen still never left "Transcribing"
  // without a hard reload - production never double-invokes, so this exact
  // sequence never happened there, which is what made it look like a
  // dev-only Next.js quirk rather than an app bug. Fix: read+decide what to
  // seed *before* calling setPageStates (a plain, non-reentrant read), keep
  // the updater itself a pure function of (prev, incoming), and only mutate
  // the ref once that decision is made - never inside the updater.
  const seededPagesRef = useRef<Set<string>>(
    new Set(pages.filter((p) => p.status === "ready_for_review").map((p) => p.id))
  );
  function applyIncomingPages(incoming: NotePage[]) {
    const unseeded = incoming.filter((page) => !seededPagesRef.current.has(page.id));
    if (unseeded.length === 0) return;

    setPageStates((prev) => {
      const byId = new Map(prev.map((p) => [p.id, p]));
      for (const page of unseeded) byId.set(page.id, toPageState(page));
      // Preserve page order (byId may have inserted in prop order already,
      // but incoming is always sorted by page_number - safe to re-derive).
      return incoming.map((p) => byId.get(p.id) ?? toPageState(p));
    });

    for (const page of unseeded) {
      if (page.status === "ready_for_review") seededPagesRef.current.add(page.id);
    }
  }

  useEffect(() => {
    applyIncomingPages(pages);
  }, [pages]);

  // Async processing (see src/lib/jobs.ts): upload/retry now enqueue a job
  // per page and return immediately, so this screen has to poll rather than
  // assume every page is done by the time it renders. Polling re-fetches the
  // server component via router.refresh(), which re-renders this component
  // with a fresh `pages` prop - the effect above re-runs on that prop change
  // and applies it through the same seed-merge, and this effect stops itself
  // once no page is still uploaded/transcribing.
  //
  // Drives the "Xs so far" elapsed-time readout below - see useNow's own
  // comment for why this isn't just a plain useState(Date.now()).
  const now = useNow(anyPageWorking);

  useEffect(() => {
    if (!anyPageWorking) return;
    const interval = setInterval(() => router.refresh(), 2000);
    return () => clearInterval(interval);
  }, [anyPageWorking, router]);

  function updateSegment(pageId: string, segmentId: string, text: string) {
    setPageStates((prev) =>
      prev.map((p) =>
        p.id === pageId
          ? { ...p, segments: p.segments.map((s) => (s.id === segmentId ? { ...s, text } : s)) }
          : p
      )
    );
    setSavedMessage(null);
  }

  // The AI can misjudge what's crossed out, and crossed-out text is left out
  // of the note on save - so every struck segment gets a toggle to bring it
  // back as normal text (and to undo that).
  function toggleCrossedOut(pageId: string, segmentId: string) {
    const current = pageStates
      .find((p) => p.id === pageId)
      ?.segments.find((s) => s.id === segmentId);
    if (!current) return;
    const nowCrossedOut = !current.crossedOut;
    setPageStates((prev) =>
      prev.map((p) =>
        p.id === pageId
          ? {
              ...p,
              segments: p.segments.map((s) =>
                s.id === segmentId ? { ...s, crossedOut: nowCrossedOut } : s
              ),
            }
          : p
      )
    );
    setUnstruckIds((prev) => {
      const next = new Set(prev);
      if (nowCrossedOut) next.delete(segmentId);
      else next.add(segmentId);
      return next;
    });
    setSavedMessage(null);
  }

  // Split/merge (2026-09-16, Steps C+D of the formatting roadmap - see
  // 09-walking-skeleton-architecture.md): "Enter to split, Backspace to
  // merge" per the earlier interaction-design decision. Both operate purely
  // on the flat per-page segment array and its startsNewBlock flags - see
  // toLines() above - so neither needs to know about lines/blocks directly:
  // splitting always inserts a fresh startsNewBlock:true segment right after
  // the split point (a new line boundary), and merging always deletes
  // whatever segment sat at the merge point (erasing a line boundary if it
  // happened to be one). Segment ids created here are never sent anywhere
  // for the server to "issue" - see generateSegmentId's comment - and a
  // segment simply not being in the array Save sends is what deletes it
  // server-side (see the PATCH handler's per-segment loop).
  //
  // Both need to move the text cursor to a segment that doesn't exist in the
  // DOM until after this render commits (the new segment from a split, or
  // the now-larger previous segment after a merge) - textareaRefs below is
  // how the effect finds it once it does. The pending request itself lives
  // in a plain ref rather than state: the effect only ever needs to read it
  // once per commit and clear it, and clearing it with setState would be a
  // second setState call from inside an effect body purely to reset
  // bookkeeping, not to synchronize anything - focusTick's own setState
  // (from requestFocus, in the same event handler that already changes
  // pageStates) is what triggers the one render this needs.
  const textareaRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const pendingFocusRef = useRef<{ segmentId: string; cursorPos: number } | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  function requestFocus(segmentId: string, cursorPos: number) {
    pendingFocusRef.current = { segmentId, cursorPos };
    setFocusTick((t) => t + 1);
  }
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    const el = textareaRefs.current.get(pending.segmentId);
    if (el) {
      autoGrow(el);
      el.focus();
      el.setSelectionRange(pending.cursorPos, pending.cursorPos);
    }
  }, [focusTick]);

  // Enter within a segment: splits it into two segments at the cursor
  // (replacing any selection, same as typing over it would). The new second
  // half always starts a new line - that's what "split" means here - and
  // inherits everything else (structureType, crossedOut, emphasis,
  // sourceRegion) from the segment it came from, since
  // it's literally the same handwritten span just divided in two. Cursor
  // lands at the very start of the new segment, matching where the text
  // that used to follow the cursor now begins.
  // Flag navigator: jump to the next/previous segment still marked for
  // review, in reading order across pages. Moving focus is what opens the
  // segment for editing, so this reuses requestFocus.
  const flaggedSegmentCount = flaggedCount;
  function goToFlag(step: 1 | -1) {
    const order = allSegments.map((s) => s.id);
    const flagged = allSegments.filter((s) => s.reviewRequired);
    if (flagged.length === 0) return;
    const here = activeSegmentId ? order.indexOf(activeSegmentId) : -1;
    const target =
      step === 1
        ? (flagged.find((s) => order.indexOf(s.id) > here) ?? flagged[0])
        : ([...flagged].reverse().find((s) => here === -1 || order.indexOf(s.id) < here) ??
          flagged[flagged.length - 1]);
    setView("review");
    requestFocus(target.id, 0);
    // Focus alone scrolls only as far as needed, which can leave the word
    // under the sticky header or the flag bar; centre it instead.
    setTimeout(() => {
      textareaRefs.current.get(target.id)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 50);
  }
  const flagPosition = activeSegmentId
    ? allSegments.filter((s) => s.reviewRequired).findIndex((s) => s.id === activeSegmentId) + 1
    : 0;
  const goToFlagRef = useRef(goToFlag);
  useEffect(() => {
    goToFlagRef.current = goToFlag;
  });
  // Option+Down / Option+Up (Alt on other keyboards) move between flags from
  // anywhere on the page, including from inside a segment being edited.
  useEffect(() => {
    function handleFlagKeys(e: KeyboardEvent) {
      if (!e.altKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
      e.preventDefault();
      goToFlagRef.current(e.key === "ArrowDown" ? 1 : -1);
    }
    window.addEventListener("keydown", handleFlagKeys);
    return () => window.removeEventListener("keydown", handleFlagKeys);
  }, []);

  function handleSplitSegment(pageId: string, segmentId: string, selStart: number, selEnd: number) {
    const newId = generateSegmentId();
    setPageStates((prev) =>
      prev.map((p) => {
        if (p.id !== pageId) return p;
        const idx = p.segments.findIndex((s) => s.id === segmentId);
        if (idx === -1) return p;
        const original = p.segments[idx];
        const before = original.text.slice(0, selStart);
        const after = original.text.slice(selEnd);
        const segments = [...p.segments];
        segments.splice(
          idx,
          1,
          { ...original, text: before },
          { ...original, id: newId, text: after, startsNewBlock: true, confidence: 1, reviewRequired: false }
        );
        return { ...p, segments };
      })
    );
    requestFocus(newId, 0);
    setSavedMessage(null);
  }

  // Backspace at the very start of a segment (cursor collapsed, nothing
  // selected): merges it backward into whatever segment precedes it on this
  // page, deleting it as its own segment. This is the exact inverse of
  // split above - if the merged-away segment happened to be the one
  // starting a new block, that block boundary goes away with it and its
  // text folds directly into the end of the previous line; if it was
  // already a same-block continuation, this reduces two adjacent fragments
  // of one line to one.
  //
  // Whether a space gets inserted at the join depends on which of those two
  // cases this is, and it has to - they need opposite answers:
  //  - startsNewBlock (a paragraph/line boundary is being removed): no
  //    space, direct concatenation. This is what makes merge the exact
  //    inverse of split - split always marks its new second half
  //    startsNewBlock so backspacing it right back off exactly restores the
  //    original, un-split text, with nothing inserted. It also matches how
  //    every mainstream word processor merges two paragraphs.
  //  - same-block continuation (e.g. a low-confidence word pulled out mid-
  //    sentence, per startsNewBlock's own doc comment): these two segments
  //    were already rendered/exported with a space between them purely by
  //    virtue of being separate segments in the same line (see
  //    renderLineSegments/docsExport.ts) - once merged into one segment
  //    that convention no longer applies, so a space has to be inserted
  //    explicitly here or the merge would visibly run two words together
  //    ("watchtowfr" + "today." silently becoming "watchtowfrtoday.").
  function handleMergeSegmentBackward(pageId: string, segmentId: string) {
    // Where the cursor should land is decided up front from the current
    // render's state, never from inside the setPageStates updater below.
    // React runs updaters lazily (during the next render, not when
    // setPageStates is called), so a value captured inside one isn't set
    // yet by the time the line after setPageStates reads it. That was the
    // original version of this function (fixed 2026-09-29): the join itself
    // worked, but the cursor target was always still null, so focus fell to
    // <body> and whatever the user typed next went nowhere. Same class of
    // bug as PR #23's impure-updater fix - keep updaters pure.
    const page = pageStates.find((p) => p.id === pageId);
    const idx = page ? page.segments.findIndex((s) => s.id === segmentId) : -1;
    if (!page || idx <= 0) return; // nothing before it on this page to merge into
    const previousAtKeypress = page.segments[idx - 1];

    setPageStates((prev) =>
      prev.map((p) => {
        if (p.id !== pageId) return p;
        const i = p.segments.findIndex((s) => s.id === segmentId);
        if (i <= 0) return p;
        const current = p.segments[i];
        const previous = p.segments[i - 1];
        const needsSpace =
          !current.startsNewBlock &&
          previous.text.length > 0 &&
          current.text.length > 0 &&
          !/\s$/.test(previous.text) &&
          !/^\s/.test(current.text);
        const mergedText = previous.text + (needsSpace ? " " : "") + current.text;
        const segments = [...p.segments];
        segments.splice(i - 1, 2, { ...previous, text: mergedText });
        return { ...p, segments };
      })
    );
    requestFocus(previousAtKeypress.id, previousAtKeypress.text.length);
    setSavedMessage(null);
  }

  // Local-only until Save - the tags/folder edits ride along with the same
  // PATCH as segments/title, so nothing is written to the server until the
  // user hits Save (matches how segment/title edits already behave).
  function addTag(name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (tags.some((t) => t.name.toLowerCase() === trimmed.toLowerCase())) {
      setTagInput("");
      return;
    }
    setTags((prev) => [
      ...prev,
      { id: `local-${trimmed}`, name: trimmed, source: "user", confidence: null },
    ]);
    setTagInput("");
    setSavedMessage(null);
  }

  function removeTag(id: string) {
    setTags((prev) => prev.filter((t) => t.id !== id));
    setSavedMessage(null);
  }

  async function handleSave() {
    setSaving(true);
    setErrorMessage(null);

    const initialById = new Map(pages.flatMap((p) => p.segmentsCurrent.map((s) => [s.id, s.text])));
    const changedCount = allSegments.filter((s) => initialById.get(s.id) !== s.text).length;

    try {
      const res = await fetch(`/api/notes/${noteId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          pages: pageStates
            .filter((p) => p.status === "ready_for_review")
            .map((p) => ({
              pageId: p.id,
              segments: p.segments.map((s) => ({
                id: s.id,
                text: s.text,
                structureType: s.structureType,
                // Always sent now, not just for existing AI segments - the
                // client is the source of truth for block boundaries once
                // split/merge can create and delete segments the AI never
                // produced (see the PATCH handler's comment).
                startsNewBlock: s.startsNewBlock,
                crossedOut: s.crossedOut,
              })),
            })),
          folderId,
          tags: tags.map((t) => t.name),
          ...(chapterValue !== "invalid" && chapterValue !== initialChapterNumber ? { chapterNumber: chapterValue } : {}),
        }),
      });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Save failed."));
      // The server just left crossed-out text out of the saved note - drop it
      // here too, so the screen matches what was saved without a reload.
      setPageStates((prev) => prev.map((p) => ({ ...p, segments: withoutCrossedOut(p.segments) })));
      setUnstruckIds(new Set());
      setSavedMessage(
        changedCount > 0
          ? // Learning from corrections now runs in the background after the
            // save returns (jobs.ts's evaluate_corrections), so "recorded"
            // would claim something that hasn't happened yet.
            `Saved - learning from ${changedCount} correction${changedCount === 1 ? "" : "s"} in the background.`
          : "Saved."
      );
      router.refresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  // Adds pages to the end of this note (2026-11-13) - for a chapter written
  // in instalments. The new pages transcribe in the background like any
  // upload; the refresh below brings them in as unseeded pages (see
  // applyIncomingPages), which starts the polling loop, while pages already
  // on screen - and any unsaved edits on them - are left exactly as they are.
  async function handleAddPages(files: File[]) {
    if (files.length === 0) return;
    setAddingPages(true);
    setAddPagesError(null);
    try {
      const formData = new FormData();
      for (const file of files) formData.append("images", file);
      const res = await fetch(`/api/notes/${noteId}/pages`, { method: "POST", body: formData });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't add those pages."));
      router.refresh();
    } catch (err) {
      setAddPagesError(err instanceof Error ? err.message : "Couldn't add those pages.");
    } finally {
      setAddingPages(false);
    }
  }

  // Moves a whole page - photo and text together - one place earlier or
  // later (2026-11-05), for photos that were uploaded out of order. Saved
  // right away via its own route; the page objects themselves move, so any
  // unsaved text edits on them come along untouched.
  async function handleMovePage(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= pageStates.length) return;
    const nextOrder = [...pageStates];
    [nextOrder[index], nextOrder[target]] = [nextOrder[target], nextOrder[index]];

    setReorderingPages(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/pages/reorder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pageIds: nextOrder.map((p) => p.id) }),
      });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't move that page."));
      const data: { title: string | null; titleSource: "ai" | "user" } = await res.json();
      const order = new Map(nextOrder.map((p, i) => [p.id, i]));
      setPageStates((prev) =>
        [...prev]
          .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
          .map((p, i) => ({ ...p, pageNumber: i + 1 }))
      );
      // The automatic title follows the new page 1 - unless the user has
      // already typed over it here.
      if (data.titleSource === "ai" && data.title && titleIsAiSuggested) {
        setTitle(data.title);
        setAiTitle(data.title);
      }
      router.refresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Couldn't move that page.");
    } finally {
      setReorderingPages(false);
    }
  }

  // A page photographed sideways and transcribed before photos were turned
  // upright automatically: read it again, which turns the photo upright
  // first (pageOrientation.ts). Replaces the page's transcription.
  async function handleRereadUpright(pageId: string, pageNumber: number) {
    const ok = window.confirm(
      `Turn page ${pageNumber}'s photo upright and read it again? This replaces page ${pageNumber}'s ` +
        "transcription, including any corrections you made to it."
    );
    if (!ok) return;
    setRetryingPageIds((prev) => new Set(prev).add(pageId));
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/pages/${pageId}/reread`, { method: "POST" });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't read the page again."));
      router.refresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Couldn't read the page again.");
    } finally {
      setRetryingPageIds((prev) => {
        const next = new Set(prev);
        next.delete(pageId);
        return next;
      });
    }
  }

  async function handleRetryPage(pageId: string) {
    setRetryingPageIds((prev) => new Set(prev).add(pageId));
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pageId }),
      });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Retry failed."));
      router.refresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Retry failed.");
    } finally {
      setRetryingPageIds((prev) => {
        const next = new Set(prev);
        next.delete(pageId);
        return next;
      });
    }
  }

  // "Delete original image only" (03-ux-screens.md §6) - distinct from
  // deleting the whole note below: this keeps the transcription and just
  // discards the source photo, irreversibly, so it asks first.
  async function handleDeleteImage(pageId: string) {
    const ok = window.confirm(
      "Delete this page's original photo? The transcription stays, but the photo itself can't be recovered afterward."
    );
    if (!ok) return;

    setDeletingImagePageIds((prev) => new Set(prev).add(pageId));
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/pages/${pageId}/delete-image`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't delete the image."));
      setPageStates((prev) => prev.map((p) => (p.id === pageId ? { ...p, imageRemoved: true } : p)));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Couldn't delete the image.");
    } finally {
      setDeletingImagePageIds((prev) => {
        const next = new Set(prev);
        next.delete(pageId);
        return next;
      });
    }
  }

  // "Delete transcription only" - the mirror of handleDeleteImage above:
  // keeps the photo and just discards the transcribed text, irreversibly.
  // Clears segments locally too (not just transcriptionRemoved), so an
  // already-open textarea for this page doesn't keep showing text that's
  // gone server-side - and so a later Save has nothing stale to send for
  // this page (the server independently guards against this anyway, see
  // delete-transcription/route.ts's doc comment).
  async function handleDeleteTranscription(pageId: string) {
    const ok = window.confirm(
      "Delete this page's transcription? The photo stays, but the transcribed text can't be recovered afterward."
    );
    if (!ok) return;

    setDeletingTranscriptionPageIds((prev) => new Set(prev).add(pageId));
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/pages/${pageId}/delete-transcription`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't delete the transcription."));
      setPageStates((prev) =>
        prev.map((p) => (p.id === pageId ? { ...p, transcriptionRemoved: true, segments: [] } : p))
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Couldn't delete the transcription.");
    } finally {
      setDeletingTranscriptionPageIds((prev) => {
        const next = new Set(prev);
        next.delete(pageId);
        return next;
      });
    }
  }

  // Exports (or re-exports, updating the same Doc in place - see
  // docsExport.ts) the note as it's currently saved on the server. Uses
  // last-saved content, not in-progress unsaved edits, same as how Save
  // itself works - this button doesn't implicitly save first, so an
  // unsaved edit isn't silently included.
  //
  // If the linked Doc was edited in Google Docs since the last export, the
  // server refuses (409, code "doc_changed") rather than overwrite that
  // rework; asCopy then writes the draft into a separate new Doc, leaving
  // the note linked to the one being reworked.
  async function handleExportToGoogle(asCopy = false) {
    setExportingToGoogle(true);
    setGoogleExportError(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/export-to-docs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asCopy }),
      });
      if (res.status === 409) {
        const data = await res.clone().json().catch(() => null);
        if (data?.code === "doc_changed") {
          setGoogleDocChanged(true);
          return;
        }
      }
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Export failed."));
      const data = await res.json();
      if (data.linked) setGoogleDocUrl(data.url);
      else setGoogleCopyUrl(data.url);
      setGoogleDocChanged(false);
      window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      setGoogleExportError(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setExportingToGoogle(false);
    }
  }

  // Reads the linked Doc now. Runs on its own when the note opens (quiet:
  // a failed read there just leaves the last version shown, without an
  // error), and from "Check Google Docs now".
  async function handleSyncFromGoogle({ quiet = false }: { quiet?: boolean } = {}) {
    setSyncingFromGoogle(true);
    setGoogleSyncError(null);
    try {
      const res = await fetch(`/api/notes/${noteId}/sync-from-docs`, { method: "POST" });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't read the Google Doc."));
      const data = await res.json();
      if (data.result === "doc_missing") {
        setGoogleSyncError("The linked Google Doc no longer exists. The last version read from it is kept below.");
      }
      setRevisedText(data.revisedText);
      setRevisedSyncedAt(data.revisedSyncedAt);
    } catch (err) {
      if (!quiet) setGoogleSyncError(err instanceof Error ? err.message : "Couldn't read the Google Doc.");
    } finally {
      setSyncingFromGoogle(false);
    }
  }

  // Opening a note reworked in Google Docs reads its Doc, so the revised
  // version shown here (and used by search) is current. Once per open.
  const checkedDocOnOpen = useRef(false);
  useEffect(() => {
    if (checkedDocOnOpen.current || !googleConnected || !initialGoogleDocUrl) return;
    checkedDocOnOpen.current = true;
    void handleSyncFromGoogle({ quiet: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per open, by design
  }, []);

  async function handleDelete() {
    const ok = window.confirm("Move this note to Trash? You can restore it from Trash later.");
    if (!ok) return;

    setDeleting(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/notes/${noteId}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await extractErrorMessage(res, "Delete failed."));
      router.push("/library");
      router.refresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Delete failed.");
      setDeleting(false);
    }
  }

  // Renders one line's segments as individually-editable, auto-growing
  // textareas (a line is split into several segments only where the AI
  // wanted to score a word's confidence separately, or at crossed-out text).
  function renderLineSegments(pageId: string, segments: TranscriptSegment[]) {
    // The close-up needs the page's photo and the segment's region on it -
    // the same conditions popoutVisible checks - so the magnifier is only
    // offered where clicking it would actually show something.
    const page = pageStates.find((p) => p.id === pageId);
    const pageHasImage = Boolean(page && page.imagePath && !page.imageRemoved);
    return segments.map((segment) => {
      const showMagnifier =
        pageHasImage && Boolean(segmentRegion(page, segment.id)) && activeSegmentId === segment.id;
      const titleParts = [
        segment.crossedOut
          ? "Crossed out in the original - left out of the note when you save"
          : null,
        segment.reviewRequired ? "Needs review - AI wasn't confident here" : null,
      ].filter(Boolean);
      const showToggle = segment.crossedOut || unstruckIds.has(segment.id);
      return (
        <Fragment key={segment.id}>
          <textarea
            ref={(el) => {
              if (el) {
                textareaRefs.current.set(segment.id, el);
                autoGrow(el);
              } else {
                textareaRefs.current.delete(segment.id);
              }
            }}
            rows={1}
            className={[
              "segment-input",
              segment.reviewRequired ? "flagged" : "",
              segment.crossedOut ? "crossed-out" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            title={titleParts.length ? titleParts.join(" — ") : undefined}
            value={segment.text}
            onChange={(e) => {
              updateSegment(pageId, segment.id, e.target.value);
              autoGrow(e.currentTarget);
            }}
            onFocus={() => handleSegmentFocus(segment.id)}
            onBlur={handleSegmentBlur}
            onKeyDown={(e) => {
              // Enter always splits (never inserts a literal newline into a
              // segment's text - these are meant to be single flowing lines,
              // see the <textarea>-not-<input> comment above). Backspace only
              // triggers a merge when the cursor is collapsed at position 0 -
              // anything else (a selection, or the cursor mid-text) is left to
              // the textarea's own default editing behavior.
              if (e.key === "Enter") {
                e.preventDefault();
                handleSplitSegment(pageId, segment.id, e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
              } else if (e.key === "Backspace" && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
                e.preventDefault();
                handleMergeSegmentBackward(pageId, segment.id);
              }
            }}
          />
          {showMagnifier && (
            <button
              type="button"
              className="zoom-trigger"
              // preventDefault on pointer/mouse down keeps focus in the
              // segment's textarea: without it, pressing the button blurs the
              // textarea first, which clears activeSegmentId and unmounts this
              // button before its click can land. Keeping focus also means
              // the cursor is still where it was after the close-up closes.
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openPopout(segment.id)}
              title="Show this part of the photo close up"
              aria-label="Show this part of the photo close up"
            >
              <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
                <circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="2" />
                <line x1="12.6" y1="12.6" x2="17.5" y2="17.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
              </svg>
            </button>
          )}
          {showToggle && (
            <button
              type="button"
              className="strike-toggle"
              onClick={() => toggleCrossedOut(pageId, segment.id)}
              title={
                segment.crossedOut
                  ? "Not crossed out - keep this text in the note"
                  : "Crossed out after all - leave this text out of the note"
              }
            >
              {segment.crossedOut ? "keep" : "strike"}
            </button>
          )}
        </Fragment>
      );
    });
  }

  return (
    <div className="note-view">
      <header className="note-header">
        <div className="note-header-main">
          <p className="note-breadcrumb">
            <a href={folderId ? `/library?folder=${folderId}` : "/library?folder=none"}>
              {currentFolder?.name ?? "Loose pages"}
            </a>
          </p>
          <h1 className="title-row">
            <input
              className="note-title-input"
              aria-label="Title"
              placeholder="Untitled note"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            {titleIsAiSuggested && title.trim() && (
              <span className="tag-ai-label title-ai-label" title="Suggested automatically - edit to make it yours">
                AI
              </span>
            )}
          </h1>
          <div className="note-chips">
            <span>
              {pageStates.length} page{pageStates.length === 1 ? "" : "s"}
            </span>
            {flaggedCount > 0 && (
              <span className="chip chip-flag">{flaggedCount} to check</span>
            )}
            {revisedText ? (
              <span className="chip chip-docs">Revised in Docs</span>
            ) : googleDocUrl ? (
              <span className="chip chip-done">Exported to Docs</span>
            ) : null}
          </div>
        </div>

        <div className="view-tabs" role="tablist" aria-label="View">
          <button type="button" role="tab" aria-selected={view === "review"} onClick={() => showView("review")}>
            Review
          </button>
          <button type="button" role="tab" aria-selected={view === "read"} onClick={() => showView("read")}>
            Read
          </button>
          {googleDocUrl && (
            <button type="button" role="tab" aria-selected={view === "docs"} onClick={() => showView("docs")}>
              Docs revision
            </button>
          )}
        </div>

        <div className="note-header-actions">
          {hasAnyReadyPage && (
            <button className="button" onClick={handleSave} disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </button>
          )}
          {hasAnyReadyPage &&
            googleConfigured &&
            (googleConnected ? (
              <button
                className="button secondary"
                onClick={() => handleExportToGoogle()}
                disabled={exportingToGoogle}
              >
                {exportingToGoogle ? "Exporting…" : googleDocUrl ? "Re-export to Docs" : "Export to Docs"}
              </button>
            ) : (
              <a className="button secondary" href="/api/integrations/google/connect">
                Connect Google Docs
              </a>
            ))}
          <details className="menu">
            <summary className="button secondary menu-trigger" aria-label="More actions">
              ⋯
            </summary>
            <div className="menu-list">
              {hasAnyReadyPage && (
                <button type="button" onClick={(e) => { closeMenu(e); handleCopyNote(); }}>
                  Copy text
                </button>
              )}
              {googleDocUrl && (
                <a href={googleDocUrl} target="_blank" rel="noopener noreferrer" onClick={closeMenu}>
                  Open in Google Docs
                </a>
              )}
              {googleDocUrl && googleConnected && (
                <button
                  type="button"
                  onClick={(e) => { closeMenu(e); void handleSyncFromGoogle(); }}
                  disabled={syncingFromGoogle}
                >
                  {syncingFromGoogle ? "Checking Google Docs…" : "Check Google Docs now"}
                </button>
              )}
              <button
                type="button"
                className="menu-danger"
                onClick={(e) => { closeMenu(e); void handleDelete(); }}
                disabled={deleting}
              >
                {deleting ? "Moving to Trash…" : "Move to Trash"}
              </button>
            </div>
          </details>
        </div>
      </header>

      {hasAnyReadyPage && (
        <div className="note-organize">
          <div className="organize-row">
            <label className="muted" htmlFor="folder-select">
              Project
            </label>
            <select
              id="folder-select"
              className="field folder-select"
              value={folderId ?? ""}
              onChange={(e) => {
                setFolderId(e.target.value || null);
                setSavedMessage(null);
              }}
            >
              <option value="">No project</option>
              {allFolders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </div>
          <div className="organize-row">
            <label className="muted" htmlFor="chapter-input">
              Chapter
            </label>
            <input
              id="chapter-input"
              className="field chapter-input"
              inputMode="numeric"
              placeholder="–"
              value={chapterInput}
              onChange={(e) => setChapterInput(e.target.value)}
              aria-invalid={chapterValue === "invalid"}
              title="A number, or Prologue. Orders this note on its project's shelf."
            />
          </div>
          <div className="tags-editor">
            {tags.map((t) => (
              <span key={t.id} className={`tag-chip${t.source === "ai" ? " ai-suggested" : ""}`}>
                {t.name}
                {t.source === "ai" && <span className="tag-ai-label">AI</span>}
                <button
                  type="button"
                  className="tag-remove"
                  aria-label={`Remove tag ${t.name}`}
                  onClick={() => removeTag(t.id)}
                >
                  ×
                </button>
              </span>
            ))}
            <input
              className="tag-input"
              list="tag-suggestions"
              placeholder="Add a tag…"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTag(tagInput);
                }
              }}
            />
            <datalist id="tag-suggestions">
              {allTagNames.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </div>
        </div>
      )}

      {view === "read" && (
        <article className="read-view">
          {pageStates
            .filter((p) => p.status === "ready_for_review" && !p.transcriptionRemoved)
            .map((p) =>
              toLines(withoutCrossedOut(p.segments))
                .map((line) => ({ id: line.segments[0].id, text: lineText(line.segments) }))
                .filter((line) => line.text)
                .map((line) => <p key={line.id}>{line.text}</p>)
            )}
          {!hasAnyReadyPage && <p className="muted">Nothing to read yet - the pages are still being transcribed.</p>}
        </article>
      )}

      {view === "docs" && googleDocUrl && (
        <section className="docs-view">
          <p className="docs-view-note">
            {revisedText
              ? `This is the reworked version from Google Docs${revisedSyncedAt ? `, read ${new Date(revisedSyncedAt).toLocaleString()}` : ""}. Search and Ask use it. Edit it in Google Docs; your handwritten draft stays as written.`
              : `The Doc still matches this draft. Rework it in Google Docs and the new version will show up here: Inkwell reads the Doc when you open this note or ask a question${revisedSyncedAt ? ` (last checked ${new Date(revisedSyncedAt).toLocaleString()})` : ""}.`}{" "}
            <a href={googleDocUrl} target="_blank" rel="noopener noreferrer">
              Open in Google Docs
            </a>
          </p>
          {revisedText && <div className="revised-text">{revisedText}</div>}
          {googleSyncError && (
            <p className="toast error" role="alert">
              ⚠ {googleSyncError}
            </p>
          )}
        </section>
      )}

      {view === "review" && (
      <>
      {anyPageWorking && pageStates.length > 1 && (
        // Real, not simulated: a genuine count of pages that have left the
        // queue (one way or another) out of the note's total - see
        // settledPageCount above. Only shown for multi-page notes; a
        // single-page note's own per-page block below already says
        // everything there is to say.
        <div className="pages-progress" role="status" aria-live="polite">
          <div
            className="progress-track"
            role="progressbar"
            aria-valuenow={settledPageCount}
            aria-valuemin={0}
            aria-valuemax={pageStates.length}
            aria-label="Pages processed"
          >
            <div
              className="progress-fill"
              style={{ width: `${(settledPageCount / pageStates.length) * 100}%` }}
            />
          </div>
          <p className="muted pages-progress-label">
            {settledPageCount} of {pageStates.length} pages processed - this updates automatically.
          </p>
        </div>
      )}

      {pageStates.map((page, pageIndex) => {
        const lines = toLines(page.segments);
        const isRetrying = retryingPageIds.has(page.id);
        const activeRegion = segmentRegion(page, activeSegmentId);
        return (
          <div key={page.id} className="note-page-block">
            <div className="note-page-header">
              <p className="muted note-page-label">
                Page {pageIndex + 1} of {pageStates.length}
              </p>
              <details className="menu page-menu">
                <summary className="menu-trigger page-menu-trigger" aria-label={`Page ${pageIndex + 1} actions`}>
                  ⋯
                </summary>
                <div className="menu-list">
                  {pageStates.length > 1 && (
                    <>
                      <button
                        type="button"
                        onClick={(e) => { closeMenu(e); void handleMovePage(pageIndex, -1); }}
                        disabled={pageIndex === 0 || anyPageWorking || reorderingPages}
                        title={anyPageWorking ? "Pages can be moved once every page has finished processing" : undefined}
                      >
                        Move page earlier
                      </button>
                      <button
                        type="button"
                        onClick={(e) => { closeMenu(e); void handleMovePage(pageIndex, 1); }}
                        disabled={pageIndex === pageStates.length - 1 || anyPageWorking || reorderingPages}
                        title={anyPageWorking ? "Pages can be moved once every page has finished processing" : undefined}
                      >
                        Move page later
                      </button>
                    </>
                  )}
                  {page.status === "ready_for_review" && !page.imageRemoved && (
                    <button
                      type="button"
                      className="menu-danger"
                      onClick={(e) => { closeMenu(e); void handleDeleteImage(page.id); }}
                      disabled={deletingImagePageIds.has(page.id)}
                    >
                      {deletingImagePageIds.has(page.id) ? "Deleting photo…" : "Delete original photo"}
                    </button>
                  )}
                  {page.status === "ready_for_review" && !page.transcriptionRemoved && (
                    <button
                      type="button"
                      className="menu-danger"
                      onClick={(e) => { closeMenu(e); void handleDeleteTranscription(page.id); }}
                      disabled={deletingTranscriptionPageIds.has(page.id)}
                    >
                      {deletingTranscriptionPageIds.has(page.id) ? "Deleting text…" : "Delete transcription"}
                    </button>
                  )}
                </div>
              </details>
            </div>

            <div className="note-page-columns">
              <div className="note-page-image">
                <div className="note-image-wrap">
                  {page.imageRemoved ? (
                    // Original removed via "Delete original image" - the
                    // transcription alongside is unaffected, this just
                    // replaces the broken/missing <img> with an honest
                    // placeholder (03-ux-screens.md §6's "clear ... state
                    // rather than a broken image or blank area").
                    <div className="image-removed-placeholder">
                      <p className="muted" style={{ margin: 0 }}>
                        Original photo deleted. The transcription is unaffected.
                      </p>
                    </div>
                  ) : !page.imagePath ? (
                    // A page created from an uploaded PDF starts with no
                    // image at all - it's rendered out of the PDF in the
                    // background (jobs.ts's rasterize_pdf stage) rather than
                    // during the upload itself, so this note may sit here
                    // for a few seconds on a large scan. Same visual pattern
                    // as the "original deleted" placeholder above, different
                    // copy - this is a normal in-progress state, not an
                    // error, and this page's status ('uploaded') keeps the
                    // existing polling loop refreshing until it resolves.
                    <div className="image-removed-placeholder">
                      <p className="muted" style={{ margin: 0 }}>
                        Extracting this page from your PDF…
                      </p>
                    </div>
                  ) : (
                    <>
                      {/* Opens the original photo at full native resolution
                          in a new tab - the in-page copy is now sized to be
                          legible on its own (see globals.css), but a
                          genuinely hard word may still need a closer look
                          than any fixed on-page size can give. */}
                      <a
                        href={photoUrl(page)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="note-image-link"
                        title="Open full-size in a new tab"
                      >
                        <img
                          src={photoUrl(page)}
                          alt="Uploaded handwritten page"
                          className="note-image"
                          // Both a ref callback and onLoad: a cached image
                          // can finish loading (and fire its native `load`
                          // event) before React ever attaches the onLoad
                          // listener, so relying on onLoad alone silently
                          // never captures the aspect ratio - and therefore
                          // never zooms - on a repeat visit to an already-
                          // cached photo. The ref callback catches that case
                          // via el.complete; onLoad still covers a fresh,
                          // not-yet-loaded image normally.
                          ref={(el) => {
                            if (el && el.complete && el.naturalWidth) handleImageLoad(page.id, el);
                          }}
                          onLoad={(e) => handleImageLoad(page.id, e.currentTarget)}
                        />
                      </a>
                      {activeRegion && (
                        <div
                          className="region-highlight"
                          style={{
                            left: `${activeRegion.bbox[0] * 100}%`,
                            width: `${activeRegion.bbox[2] * 100}%`,
                            top: `${activeRegion.bbox[1] * 100}%`,
                            height: `${activeRegion.bbox[3] * 100}%`,
                          }}
                        />
                      )}
                    </>
                  )}
                </div>

                {page.status === "ready_for_review" &&
                  !page.imageRemoved &&
                  (imgAspects[page.id] ?? 0) > 1 && (
                    <div className="sideways-notice">
                      <p className="muted">
                        This photo is sideways, so its close-ups point at the wrong place.
                      </p>
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => handleRereadUpright(page.id, page.pageNumber)}
                        disabled={retryingPageIds.has(page.id)}
                      >
                        {retryingPageIds.has(page.id) ? "Starting…" : "Turn upright and read again"}
                      </button>
                    </div>
                  )}

              </div>

              <div className="note-page-text">
                {(page.status === "uploaded" || page.status === "transcribing") && (
                  <div className="page-processing" role="status" aria-live="polite">
                    <StatusBadge status={page.status} />
                    {/* Indeterminate, deliberately - there's no reliable way to
                        turn "AI provider call in flight" into a real
                        percentage or ETA for a single page (a batch call's
                        duration depends on page count/image size, and this
                        app doesn't track enough job history yet to estimate
                        one honestly). The elapsed-time readout below gives a
                        concrete, true number instead of a guessed one. */}
                    <div className="progress-track" aria-hidden="true">
                      <div className="progress-fill indeterminate" />
                    </div>
                    <p className="muted page-processing-caption">
                      {now === null
                        ? "Starting…"
                        : `${formatElapsed(now - new Date(page.updatedAt).getTime())} so far`}{" "}
                      - this updates automatically.
                    </p>
                  </div>
                )}

                {page.status === "error" && (
                  <p className="toast error" role="alert">
                    <StatusBadge status={page.status} />: {page.errorMessage ?? "Unknown error."} The
                    original image is intact.{" "}
                    <button
                      className="button"
                      onClick={() => handleRetryPage(page.id)}
                      disabled={isRetrying}
                    >
                      {isRetrying ? "Retrying..." : "Retry this page"}
                    </button>
                  </p>
                )}

                {page.status === "ready_for_review" && page.transcriptionRemoved && (
                  // Transcription removed via "Delete transcription" - the
                  // photo alongside is unaffected, this just replaces the
                  // segment editor with an honest placeholder, same pattern
                  // as the image-removed placeholder above.
                  <div className="image-removed-placeholder">
                    <p className="muted" style={{ margin: 0 }}>
                      Transcription deleted. The original photo is unaffected.
                    </p>
                  </div>
                )}

                {page.status === "ready_for_review" && !page.transcriptionRemoved && (
                  <div className="transcription">
                    {lines.map((line) => (
                      <p key={line.segments[0].id} className="flow">
                        {renderLineSegments(page.id, line.segments)}
                        {line.segments.some((s) => s.id === activeSegmentId) && (
                          <button
                            type="button"
                            className="line-copy"
                            // Same focus-keeping trick as the magnifier: the
                            // button only exists while a segment of this line
                            // is focused, so it must not steal that focus.
                            onPointerDown={(e) => e.preventDefault()}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void copyToClipboard(lineText(line.segments), "line")}
                            title="Copy this line"
                            aria-label="Copy this line"
                          >
                            Copy line
                          </button>
                        )}
                      </p>
                    ))}
                  </div>
                )}

              </div>
            </div>
          </div>
        );
      })}

      <div className="add-pages-block">
        <input
          ref={addPagesInputRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,application/pdf"
          style={{ display: "none" }}
          onChange={(e) => {
            // Copy out of the live FileList before resetting the input, so
            // picking the same file again later still fires onChange.
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void handleAddPages(files);
          }}
        />
        <button
          type="button"
          className="button secondary"
          onClick={() => addPagesInputRef.current?.click()}
          disabled={addingPages}
        >
          {addingPages ? "Adding pages…" : "+ Add pages"}
        </button>
        <p className="muted" style={{ margin: 0 }}>
          Add photos of pages you&apos;ve written since. They go after page {pageStates.length}; the pages above keep
          their text and edits.
        </p>
        {addPagesError && (
          <p className="toast error" role="alert">
            {addPagesError}
          </p>
        )}
      </div>
      </>
      )}

      {popoutVisible && popoutPage && popoutRegion && (
        // A real modal again (2026-09-16: now that opening it is a
        // deliberate click on the magnifier button - see openPopout above -
        // rather than plain focus, there's no everyday single click left
        // for a blocking backdrop to conflict with). Clicking anywhere
        // here - the backdrop or the close-up image itself - closes it,
        // same as the close button or Escape; nothing needs its own
        // stopPropagation guard since every one of them does the same
        // thing.
        <div className="zoom-popout-backdrop" onClick={() => setPopoutSegmentId(null)}>
          <div
            className="zoom-popout"
            // Never taller than the screen: the width shrinks so the crop's
            // height stays within 85% of the viewport.
            style={{ width: `min(100%, 1100px, calc(85vh * ${popoutAspect! / popoutCrop.lineFraction}))` }}
          >
            <button type="button" className="zoom-popout-close" aria-label="Close close-up" onClick={() => setPopoutSegmentId(null)}>
              ×
            </button>
            <div
              className="zoom-popout-image-wrap"
              style={{ aspectRatio: `${popoutAspect! / popoutCrop.lineFraction}` }}
            >
              <img
                src={photoUrl(popoutPage)}
                alt="Close-up of the highlighted handwriting"
                className="zoom-popout-image"
                style={{ transform: `translateY(-${popoutCrop.offsetY * 100}%)` }}
              />
              <div
                className="region-highlight"
                style={{
                  // Full width rather than the AI-detected bbox's own left/
                  // width (2026-09-16 feedback: "the width seems a bit off
                  // ... expanded to fit the whole image"). The bbox's
                  // horizontal extent comes from gridOverlay.ts's grid-cell
                  // classification, which is naturally coarser sideways
                  // than the vertical crop math here (a deliberate,
                  // separate approximation - see verticalCrop()'s own
                  // comment) - close enough for the small inline highlight,
                  // but visibly noticeable blown up to pop-out size. The
                  // pop-out's crop is already always full photo width (see
                  // verticalCrop() - it never crops horizontally), so
                  // matching the highlight to that width instead just
                  // means "the whole visible line," not a wider guess.
                  left: 0,
                  width: "100%",
                  top: `${((popoutRegion.bbox[1] - popoutCrop.offsetY) / popoutCrop.lineFraction) * 100}%`,
                  height: `${(popoutRegion.bbox[3] / popoutCrop.lineFraction) * 100}%`,
                }}
              />
            </div>
          </div>
        </div>
      )}

      {hasAnyReadyPage && view === "review" && (
        <>
          {titleIsAiSuggested && title.trim() && (
            <p className="muted">
              The title was suggested automatically - edit it at the top, or save to keep it.
            </p>
          )}
          {tags.some((t) => t.source === "ai") && (
            <p className="muted">
              Tags marked <span className="tag-ai-label">AI</span> were suggested automatically -
              remove any that don&apos;t fit, or just save to keep them.
            </p>
          )}
          <p className="muted">
            Press Enter within a line to split it in two, or Backspace at the start of a line to
            merge it into the one above.
          </p>
          {flaggedCount > 0 && (
            <p className="muted">
              Flagged words don&apos;t have to be fixed before you save.
            </p>
          )}
          {crossedOutCount > 0 && (
            <p className="muted">
              <span className="crossed-out-sample">abc</span> {crossedOutCount} crossed-out{" "}
              {crossedOutCount === 1 ? "bit" : "bits"} of handwriting will be left out of the note
              when you save. If the AI got one wrong, click <strong>keep</strong> next to it.
            </p>
          )}

          {googleExportError && (
            <p className="toast error" role="alert">
              ⚠ {googleExportError}
            </p>
          )}
          {googleDocChanged && (
            <div className="toast error docs-changed" role="alert">
              <span>
                ⚠ This note&apos;s Google Doc has been edited since you exported it, so Inkwell
                didn&apos;t overwrite it. Your rework is safe.
              </span>
              <span className="docs-changed-actions">
                {googleDocUrl && (
                  <a className="button secondary" href={googleDocUrl} target="_blank" rel="noopener noreferrer">
                    Open the Doc
                  </a>
                )}
                <button
                  className="button secondary"
                  onClick={() => handleExportToGoogle(true)}
                  disabled={exportingToGoogle}
                >
                  Export a separate copy
                </button>
              </span>
            </div>
          )}
          {googleCopyUrl && (
            <p className="muted">
              Draft copy created:{" "}
              <a href={googleCopyUrl} target="_blank" rel="noopener noreferrer">
                open it
              </a>
              . This note stays linked to the Doc you&apos;re reworking.
            </p>
          )}

        </>
      )}

      {copyToast && (
        <p
          className={`toast copy-toast ${copyToast.kind}`}
          role={copyToast.kind === "error" ? "alert" : "status"}
        >
          {copyToast.kind === "success" ? "✓" : "⚠"} {copyToast.text}
        </p>
      )}
      {savedMessage && (
        <p className="toast success" role="status">
          ✓ {savedMessage}
        </p>
      )}
      {errorMessage && (
        <p className="toast error" role="alert">
          ⚠ {errorMessage}
        </p>
      )}

      {view === "review" && flaggedSegmentCount > 0 && (
        <div className="flag-bar" role="toolbar" aria-label="Flagged words">
          <span>
            {flagPosition > 0 ? (
              <>
                Flag <strong>{flagPosition}</strong> of {flaggedSegmentCount}
              </>
            ) : (
              <>
                <strong>{flaggedSegmentCount}</strong> to check
              </>
            )}
          </span>
          <button
            type="button"
            aria-label="Previous flagged word"
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => goToFlag(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label="Next flagged word"
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => goToFlag(1)}
          >
            ↓
          </button>
          <span className="flag-bar-hint">⌥↓ next · ⌥↑ previous</span>
        </div>
      )}
    </div>
  );
}
