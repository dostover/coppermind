"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { extractErrorMessage } from "@/lib/fetchError";
import { formatTakenAt, orderBatch, readCaptureTime, type BatchOrder } from "@/lib/photoOrder";

// Multi-page notes (FR-2.3/FR-2.4): the user can select several page images
// (or a PDF, whose own pages are expanded server-side - see
// api/notes/upload/route.ts's preparePages) at once, or add more in a
// follow-up selection - the file input stays available after a pick - see
// them listed in the order they'll be saved as pages, remove one before
// uploading, and reorder with simple up/down moves rather than a full drag
// gesture - lighter to build and just as effective for "put page 3 before
// page 2," which is the actual need (03-ux-screens.md's full
// filmstrip-with-drag is the fuller version of this same interaction).
//
// Each pick is put in a sensible starting order (2026-11-05) - by when each
// photo was taken, or by file name - since "select all" in a folder hands
// files over in whatever order the OS chooses. See lib/photoOrder.ts. Each
// pick is ordered on its own and appended, so adding more files never
// reshuffles an order the user has already adjusted by hand.
export interface CaptureProject {
  id: string;
  name: string;
  nextChapter: number;
  notes: { id: string; title: string; chapter: number | null; pages: number }[];
}

interface PickedItem {
  key: string;
  file: File;
  takenAt: number | null;
  thumbUrl: string | null;
}

let nextItemKey = 0;

export function UploadForm({
  projects,
  defaultProjectId,
  defaultNoteId,
}: {
  projects: CaptureProject[];
  defaultProjectId: string | null;
  defaultNoteId: string | null;
}) {
  const router = useRouter();
  const [items, setItems] = useState<PickedItem[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [lastOrder, setLastOrder] = useState<{ order: BatchOrder; count: number } | null>(null);
  const thumbUrlsRef = useRef<Set<string>>(new Set());
  const [status, setStatus] = useState<"idle" | "uploading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const chooseInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  // Where the pages go (2026-12-22): a project, then either a new chapter
  // (title and number filled in from the project) or the end of an existing
  // one (the same add-pages endpoint as the note page's "+ Add pages").
  const defaultNoteProject = defaultNoteId
    ? projects.find((p) => p.notes.some((n) => n.id === defaultNoteId))?.id
    : undefined;
  const [projectId, setProjectId] = useState<string>(defaultNoteProject ?? defaultProjectId ?? "");
  const project = useMemo(() => projects.find((p) => p.id === projectId), [projects, projectId]);
  const [mode, setMode] = useState<"new" | "existing">(defaultNoteId ? "existing" : "new");
  const [existingNoteId, setExistingNoteId] = useState<string>(defaultNoteId ?? project?.notes[0]?.id ?? "");
  const suggestedTitle = (p: CaptureProject | undefined) => (p ? `${p.name} Chapter ${p.nextChapter}` : "");
  const [title, setTitle] = useState(suggestedTitle(project));
  const [titleEdited, setTitleEdited] = useState(false);
  const [chapter, setChapter] = useState(project ? String(project.nextChapter) : "");

  function chooseProject(id: string) {
    const next = projects.find((p) => p.id === id);
    setProjectId(id);
    if (!titleEdited) setTitle(suggestedTitle(next));
    setChapter(next ? String(next.nextChapter) : "");
    setExistingNoteId(next?.notes[0]?.id ?? "");
    if (!next || next.notes.length === 0) setMode("new");
  }

  const existingNote = project?.notes.find((n) => n.id === existingNoteId);
  const chapterTrimmed = chapter.trim();
  const chapterInvalid = chapterTrimmed !== "" && !/^\d{1,3}$/.test(chapterTrimmed);

  async function addFiles(newFiles: File[]) {
    const accepted = newFiles.filter((f) => /^image\/(jpeg|png|webp)$/.test(f.type) || f.type === "application/pdf");
    const skipped = newFiles.length - accepted.length;
    setError(skipped > 0 ? `Skipped ${skipped} file${skipped === 1 ? "" : "s"} that ${skipped === 1 ? "isn't" : "aren't"} a JPEG, PNG, WebP or PDF.` : null);
    if (accepted.length === 0) return;
    setReadingFiles(true);
    const picked = await Promise.all(
      accepted.map(async (file): Promise<PickedItem> => {
        const thumbUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
        if (thumbUrl) thumbUrlsRef.current.add(thumbUrl);
        return { key: `item-${nextItemKey++}`, file, takenAt: await readCaptureTime(file), thumbUrl };
      })
    );
    const { items: ordered, order } = orderBatch(picked);
    setItems((prev) => [...prev, ...ordered]);
    setLastOrder(ordered.length > 1 ? { order, count: ordered.length } : null);
    setReadingFiles(false);
  }

  // Thumbnails are object URLs - released when an item is removed, and all
  // at once when leaving the page.
  useEffect(() => {
    const urls = thumbUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  function removeFile(index: number) {
    const removed = items[index];
    if (removed?.thumbUrl) {
      URL.revokeObjectURL(removed.thumbUrl);
      thumbUrlsRef.current.delete(removed.thumbUrl);
    }
    setItems((prev) => prev.filter((_, i) => i !== index));
  }

  function moveFile(index: number, direction: -1 | 1) {
    setItems((prev) => {
      const next = [...prev];
      const target = index + direction;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (items.length === 0 || chapterInvalid) return;
    if (mode === "existing" && !existingNoteId) return;
    setStatus("uploading");
    setError(null);

    const formData = new FormData();
    for (const { file } of items) formData.append("images", file);

    try {
      let noteId: string;
      if (mode === "existing") {
        const res = await fetch(`/api/notes/${existingNoteId}/pages`, { method: "POST", body: formData });
        if (!res.ok) throw new Error(await extractErrorMessage(res, "Adding pages failed."));
        noteId = existingNoteId;
      } else {
        if (projectId) formData.append("folderId", projectId);
        if (chapterTrimmed) formData.append("chapterNumber", chapterTrimmed);
        if (title.trim()) formData.append("title", title.trim());
        const res = await fetch("/api/notes/upload", { method: "POST", body: formData });
        if (!res.ok) throw new Error(await extractErrorMessage(res, "Upload failed."));
        noteId = (await res.json()).id;
      }
      router.push(`/notes/${noteId}`);
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "Upload failed.");
    }
  }

  const pageWord = (n: number) => `${n} page${n === 1 ? "" : "s"}`;
  const submitLabel =
    status === "uploading"
      ? "Uploading…"
      : items.length === 0
        ? "Add pages to continue"
        : mode === "existing"
          ? `Add ${pageWord(items.length)} to ${existingNote?.title ?? "this chapter"}`
          : `Transcribe ${pageWord(items.length)}`;

  return (
    <form onSubmit={handleSubmit} className="capture-form">
      <section className="card capture-where" aria-labelledby="capture-where-heading">
        <h2 id="capture-where-heading">Where do these pages go?</h2>
        <div className="capture-fields">
          <label className="capture-field">
            <span className="muted">Project</span>
            <select className="field" value={projectId} onChange={(e) => chooseProject(e.target.value)}>
              <option value="">No project (loose pages)</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          {project && project.notes.length > 0 && (
            <div className="capture-mode" role="radiogroup" aria-label="New or existing chapter">
              <label className={mode === "new" ? "selected" : undefined}>
                <input type="radio" name="mode" checked={mode === "new"} onChange={() => setMode("new")} />
                New chapter
              </label>
              <label className={mode === "existing" ? "selected" : undefined}>
                <input type="radio" name="mode" checked={mode === "existing"} onChange={() => setMode("existing")} />
                Add to an existing chapter
              </label>
            </div>
          )}
        </div>

        {mode === "new" ? (
          <div className="capture-fields">
            <label className="capture-field capture-title">
              <span className="muted">Title</span>
              <input
                className="field"
                value={title}
                placeholder="Leave blank and Inkwell suggests one"
                onChange={(e) => {
                  setTitle(e.target.value);
                  setTitleEdited(true);
                }}
              />
            </label>
            <label className="capture-field capture-chapter">
              <span className="muted">Chapter</span>
              <input
                className="field"
                inputMode="numeric"
                placeholder="–"
                value={chapter}
                aria-invalid={chapterInvalid}
                onChange={(e) => setChapter(e.target.value)}
              />
            </label>
          </div>
        ) : (
          <label className="capture-field">
            <span className="muted">Chapter</span>
            <select className="field" value={existingNoteId} onChange={(e) => setExistingNoteId(e.target.value)}>
              {project?.notes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.title} ({pageWord(n.pages)})
                </option>
              ))}
            </select>
            <span className="muted capture-hint">
              New pages go after its last page; the pages already there keep their text and edits.
            </span>
          </label>
        )}
      </section>

      <section
        className={`capture-drop${dragOver ? " drag-over" : ""}`}
        aria-label="Pages"
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          void addFiles(Array.from(e.dataTransfer.files));
        }}
      >
        <input
          ref={chooseInputRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,application/pdf"
          hidden
          onChange={(e) => {
            void addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        {/* A separate input with "capture" opens the camera straight away on
            a phone; desktop browsers treat it like the picker. */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          onChange={(e) => {
            void addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />

        {items.length === 0 ? (
          <div className="capture-drop-empty">
            <p className="capture-drop-title">Drop page photos here</p>
            <p className="muted">JPEG, PNG or WebP photos, or a PDF. Several at once become one chapter.</p>
            <div className="capture-drop-actions">
              <button type="button" className="button" onClick={() => chooseInputRef.current?.click()}>
                Choose photos
              </button>
              <button type="button" className="button secondary" onClick={() => cameraInputRef.current?.click()}>
                Take a photo
              </button>
            </div>
          </div>
        ) : (
          <>
            {lastOrder && (
              <p className="muted capture-order-note" role="status">
                {lastOrder.order === "taken"
                  ? `Put the ${lastOrder.count} photos in the order they were taken.`
                  : `Put the ${lastOrder.count} files in file-name order (not all of them record when they were taken).`}{" "}
                Use the arrows to fix anything.
              </p>
            )}
            <ol className="capture-grid">
              {items.map(({ key, file, takenAt, thumbUrl }, i) => (
                <li key={key} className="capture-page">
                  {thumbUrl ? (
                    // A local object URL for a file not yet uploaded.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img className="capture-thumb" src={thumbUrl} alt={`Page ${i + 1}: ${file.name}`} />
                  ) : (
                    <span className="capture-thumb capture-thumb-pdf">PDF</span>
                  )}
                  <span className="capture-page-label">
                    {file.type === "application/pdf" ? `PDF: ${file.name}` : `Page ${i + 1}`}
                    {takenAt !== null && <span className="muted"> · {formatTakenAt(takenAt)}</span>}
                  </span>
                  <span className="capture-page-actions">
                    <button
                      type="button"
                      onClick={() => moveFile(i, -1)}
                      disabled={i === 0}
                      aria-label={`Move ${file.name} earlier`}
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      onClick={() => moveFile(i, 1)}
                      disabled={i === items.length - 1}
                      aria-label={`Move ${file.name} later`}
                    >
                      →
                    </button>
                    <button type="button" onClick={() => removeFile(i)} aria-label={`Remove ${file.name}`}>
                      ×
                    </button>
                  </span>
                </li>
              ))}
              <li className="capture-add-more">
                <button type="button" onClick={() => chooseInputRef.current?.click()}>
                  + Add more
                </button>
                <button type="button" onClick={() => cameraInputRef.current?.click()}>
                  Take a photo
                </button>
              </li>
            </ol>
          </>
        )}
      </section>

      <div className="capture-submit">
        <button
          className="button"
          type="submit"
          disabled={
            items.length === 0 ||
            readingFiles ||
            status === "uploading" ||
            chapterInvalid ||
            (mode === "existing" && !existingNoteId)
          }
        >
          {submitLabel}
        </button>
        {status === "error" ? (
          <p className="toast error" role="alert">
            ⚠ {error} Your photos are still here - you can try again.
          </p>
        ) : (
          error && (
            <p className="toast error" role="alert">
              ⚠ {error}
            </p>
          )
        )}
      </div>
    </form>
  );
}
