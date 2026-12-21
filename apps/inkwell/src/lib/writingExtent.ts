// Measures where the handwriting starts and ends on a page photo, as
// fractions of the upright photo's height - the one number textRegions.ts
// needs to place segments by their position in the text. Server-only
// (sharp).
//
// Method: shrink the upright photo, estimate the paper's local brightness
// with a wide median filter (ink strokes are thin, so the median is the
// paper), and call a pixel ink where it is clearly darker than that. Rows
// with a little ink across them are lines of writing; a desk, shadow or
// page edge is dark everywhere, so it matches its own median and doesn't
// count. The outer 4% of columns (binding, page edges) are ignored, and the
// first/last row of ink must start a short run of inky rows, so a stray
// mark doesn't stretch the span.
import sharp from "sharp";
import type { WritingExtent } from "./textRegions";

const WORK_LONG_EDGE = 700;
const MEDIAN_SIZE = 31;
const INK_DARKER_BY = 40; // 0-255 grey levels below the local paper
const SIDE_MARGIN = 0.04;
const EDGE_SKIP = 0.02; // ignore the very top/bottom rows (page-stack edges)
const SMOOTH_ROWS = 9;
const INKY_ROW = 0.01; // share of a row's pixels that are ink
const RUN_ROWS = 5;

export async function measureWritingExtent(raw: Buffer): Promise<WritingExtent | null> {
  const base = sharp(raw)
    .rotate()
    .resize({ width: WORK_LONG_EDGE, height: WORK_LONG_EDGE, fit: "inside" })
    .greyscale();
  const { data: px, info } = await base.clone().raw().toBuffer({ resolveWithObject: true });
  const { data: bg } = await base.clone().median(MEDIAN_SIZE).raw().toBuffer({ resolveWithObject: true });
  const { width: W, height: H } = info;
  if (!W || !H) return null;

  const x0 = Math.floor(W * SIDE_MARGIN);
  const x1 = Math.ceil(W * (1 - SIDE_MARGIN));
  const share = new Float64Array(H);
  for (let y = 0; y < H; y++) {
    let ink = 0;
    for (let x = x0; x < x1; x++) {
      const i = y * W + x;
      if (bg[i] - px[i] > INK_DARKER_BY) ink++;
    }
    share[y] = ink / (x1 - x0);
  }

  const half = Math.floor(SMOOTH_ROWS / 2);
  const smooth = new Float64Array(H);
  for (let y = 0; y < H; y++) {
    let sum = 0;
    let n = 0;
    for (let k = Math.max(0, y - half); k <= Math.min(H - 1, y + half); k++) {
      sum += share[k];
      n++;
    }
    smooth[y] = sum / n;
  }

  const inkyRun = (y: number, dir: 1 | -1) => {
    for (let k = 0; k < RUN_ROWS; k++) {
      const r = y + dir * k;
      if (r < 0 || r >= H || smooth[r] <= INKY_ROW) return false;
    }
    return true;
  };
  const start = Math.floor(H * EDGE_SKIP);
  const end = Math.ceil(H * (1 - EDGE_SKIP)) - 1;
  let top = -1;
  for (let y = start; y <= end; y++) if (inkyRun(y, 1)) { top = y; break; }
  let bottom = -1;
  for (let y = end; y >= start; y--) if (inkyRun(y, -1)) { bottom = y; break; }
  if (top < 0 || bottom <= top) return null;
  return [top / H, (bottom + 1) / H];
}
