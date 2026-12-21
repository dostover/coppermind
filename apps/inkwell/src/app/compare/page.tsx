import Link from "next/link";
import { notesRepo } from "@/lib/db";
import { visibleText } from "@/lib/crossedOut";
import { chapterLabel } from "@/lib/chapters";
import { noteChip } from "@/components/LibraryShelves";
import { KeepVersionButton } from "@/components/KeepVersionButton";

export const dynamic = "force-dynamic";

// Side-by-side versions of one chapter (2026-12-21), reached from a shelf's
// "Chapter 19 has 3 versions" banner. The user decides which to keep;
// keeping one moves the others to Trash, where they stay recoverable.
export default async function ComparePage({ searchParams }: { searchParams: Promise<{ ids?: string }> }) {
  const { ids } = await searchParams;
  const notes = (ids ?? "")
    .split(",")
    .map((id) => notesRepo.getById(id.trim()))
    .filter((n): n is NonNullable<typeof n> => Boolean(n && !n.deleted_at))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  if (notes.length < 2) {
    return (
      <div>
        <h1>Compare versions</h1>
        <p className="muted">
          There&apos;s nothing left to compare here. <Link href="/library">Back to the Library</Link>
        </p>
      </div>
    );
  }

  const chapter = notes[0].chapter_number;
  return (
    <div className="compare">
      <p className="note-breadcrumb">
        <Link href="/library">Library</Link>
      </p>
      <h1>{chapter !== null ? `${chapterLabel(chapter)}: ${notes.length} versions` : "Compare versions"}</h1>
      <p className="muted">
        Keeping one moves the others to Trash. You can restore them from Trash if you change your mind.
      </p>
      <div className="compare-grid" style={{ gridTemplateColumns: `repeat(${notes.length}, minmax(0, 1fr))` }}>
        {notes.map((note) => {
          const text = visibleText(note.segmentsCurrent).trim();
          const words = text.match(/\S+/g)?.length ?? 0;
          const chip = noteChip(note);
          return (
            <article key={note.id} className="compare-col">
              <header className="compare-head">
                <Link href={`/notes/${note.id}`} className="compare-title">
                  {note.title ?? "Untitled note"}
                </Link>
                <span className="muted compare-meta">
                  Captured {new Date(note.created_at).toLocaleString()} · {note.pages.length} page
                  {note.pages.length === 1 ? "" : "s"} · {words.toLocaleString()} words
                </span>
                <span>
                  <span className={`chip chip-${chip.tone}`}>{chip.label}</span>
                </span>
                <KeepVersionButton keepId={note.id} discardIds={notes.filter((n) => n.id !== note.id).map((n) => n.id)} />
              </header>
              <div className="compare-text">{text || "No transcription."}</div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
