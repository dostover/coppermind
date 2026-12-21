import Link from "next/link";
import type { FolderRow, Note } from "@/lib/db";
import { visibleText } from "@/lib/crossedOut";
import { chapterLabel } from "@/lib/chapters";

// The Library as shelves (2026-12-21, stage 3 of the writer's-desk pass):
// "pick up where you left off", then one shelf per project (folder) with
// its chapters in order, then the notes not in a project yet. Replaces the
// single feed of identical cards, where a 23-chapter book read as a flat
// list with its stray duplicates mixed in.

interface Chip {
  label: string;
  tone: "flag" | "docs" | "done" | "plain" | "error";
}

// Furthest-along state wins: a chapter reworked in Docs is past its flags.
export function noteChip(note: Note): Chip {
  if (note.status === "uploaded" || note.status === "transcribing") return { label: "Transcribing…", tone: "plain" };
  if (note.status === "error") return { label: "Needs attention", tone: "error" };
  if (note.revised_text) return { label: "Revised in Docs", tone: "docs" };
  if (note.google_doc_url) return { label: "Exported", tone: "done" };
  const flagged = note.segmentsCurrent.filter((s) => s.reviewRequired).length;
  if (flagged > 0) return { label: `${flagged} to check`, tone: "flag" };
  if (note.status === "reviewed") return { label: "Reviewed", tone: "done" };
  return { label: "Ready to review", tone: "plain" };
}

function ChipView({ chip }: { chip: Chip }) {
  return <span className={`chip chip-${chip.tone}`}>{chip.label}</span>;
}

function snippet(note: Note, max = 120): string {
  const text = visibleText(note.segmentsCurrent).trim();
  return text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
}

function sortForShelf(notes: Note[]): Note[] {
  // Newest chapter first (where the writing is happening); notes without a
  // chapter number after them, newest first.
  return [...notes].sort((a, b) => {
    const ca = a.chapter_number;
    const cb = b.chapter_number;
    if (ca !== null && cb !== null && ca !== cb) return cb - ca;
    if (ca !== null && cb === null) return -1;
    if (ca === null && cb !== null) return 1;
    return b.created_at.localeCompare(a.created_at);
  });
}

// A chapter written in instalments ("Rilldale Chapter 13 pt1", "... pt 2")
// isn't a duplicate, so titles that say they're a part are left out.
const PART_TITLE = /\b(pt|part)\s*\.?\s*\d/i;

function duplicateChapters(notes: Note[]): { chapter: number; notes: Note[] }[] {
  const byChapter = new Map<number, Note[]>();
  for (const n of notes) {
    if (n.chapter_number === null || PART_TITLE.test(n.title ?? "")) continue;
    byChapter.set(n.chapter_number, [...(byChapter.get(n.chapter_number) ?? []), n]);
  }
  return [...byChapter.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([chapter, group]) => ({ chapter, notes: group }))
    .sort((a, b) => a.chapter - b.chapter);
}

function ShelfRows({ notes }: { notes: Note[] }) {
  return (
    <ol className="shelf-rows">
      {notes.map((note) => (
        <li key={note.id}>
          <Link href={`/notes/${note.id}`} className="shelf-row">
            <span className="shelf-row-num">{note.chapter_number ?? "–"}</span>
            <span className="shelf-row-title">{note.title ?? snippet(note, 60) ?? "Untitled note"}</span>
            <span className="shelf-row-pages">
              {note.pages.length} page{note.pages.length === 1 ? "" : "s"}
            </span>
            <span className="shelf-row-chip">
              <ChipView chip={noteChip(note)} />
            </span>
          </Link>
        </li>
      ))}
    </ol>
  );
}

function DuplicateBanner({ notes }: { notes: Note[] }) {
  const dupes = duplicateChapters(notes);
  if (dupes.length === 0) return null;
  return (
    <div className="shelf-dupes" role="note">
      <span>
        {dupes.map((d) => `${chapterLabel(d.chapter)} has ${d.notes.length} notes`).join(", ")}. Compare them to
        keep the right one.
      </span>
      <span className="shelf-dupes-actions">
        {dupes.map((d) => (
          <Link
            key={d.chapter}
            className="button secondary"
            href={`/compare?ids=${d.notes.map((n) => n.id).join(",")}`}
          >
            Compare {chapterLabel(d.chapter)}
          </Link>
        ))}
      </span>
    </div>
  );
}

const SHELF_PREVIEW = 6;

export function Shelf({
  title,
  href,
  notes,
  showAll,
}: {
  title: string;
  href?: string;
  notes: Note[];
  showAll?: boolean;
}) {
  const sorted = sortForShelf(notes);
  const shown = showAll ? sorted : sorted.slice(0, SHELF_PREVIEW);
  const chapters = new Set(notes.map((n) => n.chapter_number).filter((c) => c !== null)).size;
  return (
    <section className="shelf" aria-label={title}>
      <div className="shelf-header">
        {/* On a project's own page the page title already names it. */}
        {!showAll && <h2>{href ? <Link href={href}>{title}</Link> : title}</h2>}
        <span className="muted">
          {chapters > 0 ? `${chapters} chapter${chapters === 1 ? "" : "s"}` : `${notes.length} note${notes.length === 1 ? "" : "s"}`}
        </span>
        {href && !showAll && sorted.length > SHELF_PREVIEW && (
          <Link href={href} className="shelf-more">
            All {sorted.length} →
          </Link>
        )}
      </div>
      {shown.length > 0 ? (
        <ShelfRows notes={shown} />
      ) : (
        <p className="muted shelf-empty">Nothing on this shelf yet.</p>
      )}
      <DuplicateBanner notes={notes} />
    </section>
  );
}

export function LibraryShelves({ notes, folders }: { notes: Note[]; folders: FolderRow[] }) {
  const words = notes.reduce((sum, n) => sum + (visibleText(n.segmentsCurrent).match(/\S+/g)?.length ?? 0), 0);
  // By capture time, not updated_at: filing a note on a shelf touches
  // updated_at, and that isn't writing.
  const recent = [...notes].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 3);
  const folderName = new Map(folders.map((f) => [f.id, f.name]));

  // Shelves in order of most recent activity, so the book being written is on top.
  const lastActive = (folderId: string) =>
    notes.filter((n) => n.folder_id === folderId).reduce((m, n) => (n.created_at > m ? n.created_at : m), "");
  const shelves = [...folders].sort((a, b) => lastActive(b.id).localeCompare(lastActive(a.id)));
  const loose = notes.filter((n) => !n.folder_id);

  return (
    <div className="shelves">
      {words > 0 && (
        <p className="muted shelves-tally">
          About {words.toLocaleString()} words moved from notebook to page so far.
        </p>
      )}

      {recent.length > 0 && (
        <section aria-labelledby="continue-heading" className="continue">
          <h2 id="continue-heading" className="eyebrow">
            Pick up where you left off
          </h2>
          <div className="continue-grid">
            {recent.map((note) => (
              <Link key={note.id} href={`/notes/${note.id}`} className="continue-card">
                <span className="continue-project">
                  {note.folder_id ? folderName.get(note.folder_id) : "Loose pages"}
                </span>
                <span className="continue-title">{note.title ?? "Untitled note"}</span>
                <span className="continue-snippet">{snippet(note)}</span>
                <span>
                  <ChipView chip={noteChip(note)} />
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}

      {shelves.map((f) => (
        <Shelf
          key={f.id}
          title={f.name}
          href={`/library?folder=${f.id}`}
          notes={notes.filter((n) => n.folder_id === f.id)}
        />
      ))}

      {loose.length > 0 && <Shelf title="Loose pages" href="/library?folder=none" notes={loose} />}
    </div>
  );
}
