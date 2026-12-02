/** Just enough TrueType parsing to know which characters a font has and how wide they are. */
import { readFileSync } from "node:fs";

export interface Face {
  has(cp: number): boolean;
  /** Advance width in em. */
  advance(cp: number): number;
}

export function loadFace(path: string): Face {
  const b = readFileSync(path);
  const tables = new Map<string, number>();
  for (let i = 0; i < b.readUInt16BE(4); i++) tables.set(b.toString("latin1", 12 + i * 16, 16 + i * 16), b.readUInt32BE(12 + i * 16 + 8));
  const head = tables.get("head")!;
  const unitsPerEm = b.readUInt16BE(head + 18);
  const numberOfHMetrics = b.readUInt16BE(tables.get("hhea")! + 34);
  const hmtx = tables.get("hmtx")!;
  const glyphOf = cmap(b, tables.get("cmap")!);
  const width = (g: number) => b.readUInt16BE(hmtx + Math.min(g, numberOfHMetrics - 1) * 4);
  return {
    has: (cp) => glyphOf(cp) > 0,
    advance: (cp) => width(glyphOf(cp)) / unitsPerEm,
  };
}

/** Code point → glyph id, from the best Unicode subtable (format 12, else 4). */
function cmap(b: Buffer, at: number): (cp: number) => number {
  let f4 = -1;
  let f12 = -1;
  for (let i = 0; i < b.readUInt16BE(at + 2); i++) {
    const r = at + 4 + i * 8;
    const [platform, encoding] = [b.readUInt16BE(r), b.readUInt16BE(r + 2)];
    if (!(platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10)))) continue;
    const sub = at + b.readUInt32BE(r + 4);
    const format = b.readUInt16BE(sub);
    if (format === 12) f12 = sub;
    else if (format === 4) f4 = sub;
  }
  if (f12 >= 0) {
    const n = b.readUInt32BE(f12 + 12);
    return (cp) => {
      let [lo, hi] = [0, n - 1];
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = f12 + 16 + mid * 12;
        const [start, end] = [b.readUInt32BE(g), b.readUInt32BE(g + 4)];
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return b.readUInt32BE(g + 8) + cp - start;
      }
      return 0;
    };
  }
  if (f4 < 0) return () => 0;
  const segX2 = b.readUInt16BE(f4 + 6);
  const ends = f4 + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const offsets = deltas + segX2;
  return (cp) => {
    if (cp > 0xffff) return 0;
    for (let i = 0; i < segX2; i += 2) {
      if (cp > b.readUInt16BE(ends + i)) continue;
      const start = b.readUInt16BE(starts + i);
      if (cp < start) return 0;
      const delta = b.readInt16BE(deltas + i);
      const ro = b.readUInt16BE(offsets + i);
      if (!ro) return (cp + delta) & 0xffff;
      const g = b.readUInt16BE(offsets + i + ro + (cp - start) * 2);
      return g ? (g + delta) & 0xffff : 0;
    }
    return 0;
  };
}
