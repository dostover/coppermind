import { foldersRepo, notesRepo } from "@/lib/db";
import { UploadForm, type CaptureProject } from "@/components/UploadForm";

export const dynamic = "force-dynamic";

// Capture (2026-12-22, last stage of the writer's-desk pass): pages are
// filed as they come in - into a project, as its next chapter or onto the
// end of an existing one - instead of landing as loose notes to sort later.
export default async function UploadPage({
  searchParams,
}: {
  searchParams: Promise<{ project?: string; note?: string }>;
}) {
  const { project, note } = await searchParams;
  const notes = notesRepo.listAll();
  const projects: CaptureProject[] = foldersRepo.listAll().map((f) => {
    const inProject = notes.filter((n) => n.folder_id === f.id);
    const chapters = inProject
      .filter((n) => n.chapter_number !== null)
      .sort((a, b) => (b.chapter_number ?? 0) - (a.chapter_number ?? 0) || b.created_at.localeCompare(a.created_at));
    const highest = chapters[0]?.chapter_number ?? 0;
    return {
      id: f.id,
      name: f.name,
      nextChapter: chapters.length > 0 ? highest + 1 : 1,
      notes: [...chapters, ...inProject.filter((n) => n.chapter_number === null)].map((n) => ({
        id: n.id,
        title: n.title ?? "Untitled note",
        chapter: n.chapter_number,
        pages: n.pages.length,
      })),
    };
  });

  // Default to the project named in the link, else the one most recently
  // written in - the book in progress.
  const latest = [...notes].sort((a, b) => b.created_at.localeCompare(a.created_at)).find((n) => n.folder_id);
  const defaultProjectId =
    (project && projects.some((p) => p.id === project) ? project : null) ?? latest?.folder_id ?? null;
  const defaultNoteId = note && notes.some((n) => n.id === note) ? note : null;

  return (
    <div className="capture">
      <h1>Capture pages</h1>
      <p className="muted capture-intro">
        Transcription runs in the background - you&apos;ll go straight to the chapter and it fills in as each page is
        read.
      </p>
      <UploadForm projects={projects} defaultProjectId={defaultProjectId} defaultNoteId={defaultNoteId} />
    </div>
  );
}
