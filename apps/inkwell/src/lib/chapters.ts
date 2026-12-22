// Chapter numbers for the Library's shelves (2026-12-21). Notes are filed
// under a project (a folder) and ordered by chapter_number. Most of the
// user's chapters say which they are in the title ("Pompoms and Pirates -
// Chapter 12") or, for an untitled note, in their first line ("Chapter 2
// Zilzabrier looked out..."), so the number is read from there unless the
// user sets it on the note page. 0 is the prologue.
export function chapterFromText(text: string | null | undefined): number | null {
  if (!text) return null;
  const match = /\bchapter\s*(\d{1,3})\b/i.exec(text);
  if (match) return Number(match[1]);
  if (/\bprologue\b/i.test(text)) return 0;
  return null;
}

export const MAX_CHAPTER_NUMBER = 999;

export function chapterLabel(n: number): string {
  return n === 0 ? "Prologue" : `Chapter ${n}`;
}
