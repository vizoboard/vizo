// Copies fonts/ to dist/fonts and adds a TTF next to each woff2, for PNG rendering with resvg
// (which can't read WOFF2). Excalidraw splits a family into several files that share one internal
// name, and resvg would pick any of them for that name — often one without Latin glyphs. So each
// TTF gets a unique family name: the file covering "A" keeps the CSS name ("Excalifont"), the
// others become "Excalifont 2", "Excalifont 3"…; fonts.json records it as ttfFamily.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { decompress } from "wawoff2";

const src = new URL("../fonts/", import.meta.url);
const out = new URL("../dist/fonts/", import.meta.url);
mkdirSync(out, { recursive: true });

const coversA = (range) =>
  !range ||
  range.split(",").some((r) => {
    const [a, b] = r.trim().replace(/^U\+/i, "").split("-").map((x) => parseInt(x, 16));
    return 0x41 >= a && 0x41 <= (b ?? a);
  });

/**
 * The font's 'name' table with the family, subfamily, full and PostScript names replaced (Windows,
 * UTF-16BE). Other records are kept: variable fonts' axes and instances refer to them by id.
 */
function nameTable(old, family) {
  const ps = family.replace(/[^A-Za-z0-9]/g, "") + "-Regular";
  const replaced = new Map([
    [1, family],
    [2, "Regular"],
    [4, `${family} Regular`],
    [6, ps],
  ]);
  const strings = old.readUInt16BE(4);
  const kept = [];
  for (let i = 0; i < old.readUInt16BE(2); i++) {
    const r = 6 + i * 12;
    const [platform, encoding, lang, id, len, off] = [0, 2, 4, 6, 8, 10].map((k) => old.readUInt16BE(r + k));
    if (replaced.has(id) || id === 16 || id === 17) continue;
    kept.push([platform, encoding, lang, id, Buffer.from(old.subarray(strings + off, strings + off + len))]);
  }
  for (const [id, s] of replaced) kept.push([3, 1, 0x409, id, Buffer.from(s, "utf16le").swap16()]);
  kept.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
  const head = Buffer.alloc(6 + kept.length * 12);
  head.writeUInt16BE(0, 0);
  head.writeUInt16BE(kept.length, 2);
  head.writeUInt16BE(head.length, 4);
  let off = 0;
  kept.forEach(([platform, encoding, lang, id, str], i) => {
    [platform, encoding, lang, id, str.length, off].forEach((v, k) => head.writeUInt16BE(v, 6 + i * 12 + k * 2));
    off += str.length;
  });
  return Buffer.concat([head, ...kept.map((k) => k[4])]);
}

const checksum = (b) => {
  const p = Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  let sum = 0;
  for (let i = 0; i < p.length; i += 4) sum = (sum + p.readUInt32BE(i)) >>> 0;
  return sum;
};

/** Replace the font's 'name' table (appended at the end; the old bytes are left unreferenced). */
function rename(ttf, family) {
  const font = Buffer.from(ttf);
  const pad = (4 - (font.length % 4)) % 4;
  const at = font.length + pad;
  for (let i = 0; i < font.readUInt16BE(4); i++) {
    const r = 12 + i * 16;
    if (font.toString("latin1", r, r + 4) !== "name") continue;
    const start = font.readUInt32BE(r + 8);
    const table = nameTable(font.subarray(start, start + font.readUInt32BE(r + 12)), family);
    font.writeUInt32BE(checksum(table), r + 4);
    font.writeUInt32BE(at, r + 8);
    font.writeUInt32BE(table.length, r + 12);
    return Buffer.concat([font, Buffer.alloc(pad), table]);
  }
  throw new Error("no name table");
}

const manifest = JSON.parse(readFileSync(new URL("fonts.json", src), "utf8"));
const seen = new Map();
for (const f of [...manifest].sort((a, b) => Number(coversA(b.unicodeRange)) - Number(coversA(a.unicodeRange)))) {
  const n = (seen.get(f.family) ?? 0) + 1;
  seen.set(f.family, n);
  f.ttfFamily = n === 1 ? f.family : `${f.family} ${n}`;
  const woff2 = readFileSync(new URL(f.file, src));
  writeFileSync(new URL(f.file, out), woff2);
  writeFileSync(new URL(f.file.replace(/\.woff2$/, ".ttf"), out), rename(await decompress(woff2), f.ttfFamily));
}
writeFileSync(new URL("fonts.json", out), JSON.stringify(manifest, null, 1));
console.log("fonts → dist/fonts");
