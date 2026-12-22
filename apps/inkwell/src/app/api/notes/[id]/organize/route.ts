import { NextRequest, NextResponse } from "next/server";
import { foldersRepo, notesRepo } from "@/lib/db";
import { MAX_CHAPTER_NUMBER } from "@/lib/chapters";

// Files a note on a shelf - its project (folder) and/or chapter number -
// without the review screen's full save. That save also marks the note
// reviewed and rewrites its pages, which filing from the Library mustn't.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const note = notesRepo.getById(id);
  if (!note) return NextResponse.json({ error: "Note not found." }, { status: 404 });
  if (note.deleted_at) {
    return NextResponse.json({ error: "This note is in Trash - restore it first." }, { status: 409 });
  }

  let body: { folderId?: unknown; chapterNumber?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const { folderId, chapterNumber } = body;
  if (folderId !== undefined && folderId !== null && typeof folderId !== "string") {
    return NextResponse.json({ error: "folderId must be a string or null." }, { status: 400 });
  }
  if (typeof folderId === "string" && !foldersRepo.getById(folderId)) {
    return NextResponse.json({ error: "That project no longer exists." }, { status: 400 });
  }
  if (
    chapterNumber !== undefined &&
    chapterNumber !== null &&
    !(Number.isInteger(chapterNumber) && (chapterNumber as number) >= 0 && (chapterNumber as number) <= MAX_CHAPTER_NUMBER)
  ) {
    return NextResponse.json(
      { error: `chapterNumber must be a whole number from 0 to ${MAX_CHAPTER_NUMBER}, or null.` },
      { status: 400 }
    );
  }

  const now = new Date().toISOString();
  if (folderId !== undefined) notesRepo.setFolder(id, folderId as string | null, now);
  if (chapterNumber !== undefined) notesRepo.setChapterNumber(id, chapterNumber as number | null, now);
  return NextResponse.json({ id, folderId: notesRepo.getById(id)?.folder_id, chapterNumber: notesRepo.getById(id)?.chapter_number });
}
