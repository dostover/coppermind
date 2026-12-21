// Close-up highlighting by text position (2026-12-21), replacing the model's
// grid-cell guesses for where a segment sits on the photo.
//
// Why: on dense story pages the model loses count of the grid rows as it
// reads down the page (labels sit only in the left margin), so its boxes
// drift lower and lower - two rows off by the bottom of Chapter 22's first
// page, with the last eight sentences piled into the final row below the
// writing. Segments always come in reading order, though, so a segment's
// place in the page's text says where it is on the page: measure where the
// writing starts and ends on the photo (writingExtent.ts, stored per page),
// then give each segment the slice of that span its characters cover.
// Errors stay local (a line or so on pages of short lines) instead of
// building up down the page.
//
// Pure and client-safe: worked out from the current segments on every
// render, so it follows the user's splits, merges and edits with no
// re-measuring.
import type { SourceRegion, TranscriptSegment } from "./ai/types";

/** Fractions of the upright photo's height: [top of first line, bottom of last]. */
export type WritingExtent = [number, number];

// A segment of a few characters still gets a box at least this share of
// the writing's height (about one handwritten line on a dense page), so the
// highlight is visible and the close-up has a line to centre on.
const MIN_LINE_SHARE = 1 / 32;

export function regionsByText(
  segments: TranscriptSegment[],
  extent: WritingExtent | null | undefined
): Map<string, SourceRegion> {
  const regions = new Map<string, SourceRegion>();
  if (!extent || segments.length === 0) return regions;
  const [top, bottom] = extent;
  const span = bottom - top;
  if (!(span > 0)) return regions;

  // +1 per segment stands in for the space between segments.
  const lengths = segments.map((s) => s.text.length + 1);
  const total = lengths.reduce((a, b) => a + b, 0);
  const minHeight = span * MIN_LINE_SHARE;

  let before = 0;
  segments.forEach((segment, i) => {
    let y0 = top + (before / total) * span;
    let y1 = top + ((before + lengths[i]) / total) * span;
    before += lengths[i];
    if (y1 - y0 < minHeight) {
      const mid = (y0 + y1) / 2;
      y0 = Math.max(top, mid - minHeight / 2);
      y1 = Math.min(bottom, y0 + minHeight);
    }
    regions.set(segment.id, { bbox: [0, y0, 1, y1 - y0] });
  });
  return regions;
}
