/**
 * export_image: render a board (or some of its diagrams/elements) to SVG or PNG on this machine.
 * The server only hands over the raw scene (get_board_scene); nothing is rendered in the cloud.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportSvg, fontsUsed, type ExportFile } from "@vizo/diagram/export";
import type { El } from "@vizo/diagram";
import { loadFace, type Face } from "./ttf";

export const EXPORT_TOOL = {
  name: "export_image",
  title: "Export image",
  description:
    "Save a board, or some of its diagrams/elements, as a PNG or SVG file on this machine, drawn the way the board shows it (hand-drawn strokes, fonts, images). " +
    "Returns the file path, and by default a small preview image so you can check the result.",
  inputSchema: {
    type: "object",
    properties: {
      boardId: { type: "string", description: "Board id (e.g. 'b_xxx') or full board URL" },
      format: { type: "string", enum: ["png", "svg"], description: "Default png" },
      diagramIds: { type: "array", items: { type: "string" }, description: "Only these diagrams (ids from get_board), with their frame and title" },
      elementIds: { type: "array", items: { type: "string" }, description: "Only these elements; a frame brings its contents, a shape its label" },
      scale: { type: "number", minimum: 0.1, maximum: 8, description: "PNG pixels per board unit (default 2 = sharp on high-DPI screens)" },
      background: { type: "boolean", description: "Fill with the board background (default true); false gives a transparent PNG/SVG" },
      path: { type: "string", description: "Output file. Default: <board title>.<format> in the current directory (never overwrites; adds -2, -3…)" },
      preview: { type: "boolean", description: "Also return a small PNG preview to look at (default true)" },
    },
    required: ["boardId"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
} as const;

export interface ExportArgs {
  boardId: string;
  format?: "png" | "svg";
  diagramIds?: string[];
  elementIds?: string[];
  scale?: number;
  background?: boolean;
  path?: string;
  preview?: boolean;
}

export interface Scene {
  boardId: string;
  title?: string;
  elements: El[];
  files: ExportFile[];
  diagrams: { id: string; frameElementId: string }[];
}

/** Canvas limits: browsers and resvg refuse larger bitmaps. */
const MAX_SIDE = 16384;
const MAX_AREA = 16384 * 16384;
const PREVIEW_MAX_SIDE = 1200;

export class ExportError extends Error {}

/** The elements to export: everything, or the chosen ones plus what they contain or label. */
export function pickElements(scene: Scene, args: Pick<ExportArgs, "diagramIds" | "elementIds">): El[] {
  const all = scene.elements.filter((e) => !e.isDeleted);
  if (!args.diagramIds?.length && !args.elementIds?.length) return all;
  const byId = new Map(all.map((e) => [e.id, e]));
  const want = new Set<string>();
  const unknown: string[] = [];
  for (const d of args.diagramIds ?? []) {
    const diagram = scene.diagrams.find((x) => x.id === d);
    if (diagram && byId.has(diagram.frameElementId)) want.add(diagram.frameElementId);
    else unknown.push(`diagram '${d}'`);
  }
  for (const id of args.elementIds ?? []) {
    if (byId.has(id)) want.add(id);
    else unknown.push(`element '${id}'`);
  }
  if (unknown.length) throw new ExportError(`Not on this board: ${unknown.join(", ")}. Use get_board for ids.`);
  // Frames bring their children; containers and arrows bring their labels.
  for (const e of all) if (e.frameId && want.has(e.frameId)) want.add(e.id);
  for (const e of all) if (e.type === "text" && e.containerId && want.has(e.containerId)) want.add(e.id);
  return all.filter((e) => want.has(e.id));
}

// ------------------------------------------------------------------ fonts
interface FontFile {
  family: string;
  id: number;
  file: string;
  unicodeRange?: string;
  /** The TTF's own family name, which resvg matches on (added by the build). */
  ttfFamily?: string;
}
const FONT_DIR = new URL("./fonts/", import.meta.url);
let manifest: FontFile[] | null = null;
const fonts = (): FontFile[] => (manifest ??= JSON.parse(readFileSync(new URL("fonts.json", FONT_DIR), "utf8")));

function inRange(range: string | undefined, cp: number) {
  if (!range) return true;
  return range.split(",").some((r) => {
    const [a, b] = r.trim().replace(/^U\+/i, "").split("-");
    const lo = parseInt(a, 16);
    return cp >= lo && cp <= (b ? parseInt(b, 16) : lo);
  });
}

/** @font-face rules for the fonts (and only the subset files) the elements need. */
function fontCss(elements: El[]): string {
  const used = fontsUsed(elements);
  const chars = new Map<number, Set<number>>();
  for (const e of elements) {
    const id = e.type === "text" ? (e.fontFamily ?? 5) : e.type === "frame" || e.type === "magicframe" ? 2 : null;
    if (id === null) continue;
    const set = chars.get(id) ?? new Set<number>();
    for (const ch of String(e.type === "text" ? e.text : (e.name ?? "Frame"))) set.add(ch.codePointAt(0)!);
    chars.set(id, set);
  }
  return fonts()
    .filter((f) => used.has(f.id) && [...(chars.get(f.id) ?? [])].some((cp) => inRange(f.unicodeRange, cp)))
    .map((f) => {
      const data = readFileSync(new URL(f.file, FONT_DIR)).toString("base64");
      return `@font-face { font-family: "${f.family}"; src: url(data:font/woff2;base64,${data}); ${f.unicodeRange ? `unicode-range: ${f.unicodeRange}; ` : ""}}`;
    })
    .join("\n");
}

// ------------------------------------------------------------------ rendering
const unescapeXml = (s: string) => s.replace(/&(lt|gt|quot|amp);/g, (_, e: string) => ({ lt: "<", gt: ">", quot: '"', amp: "&" })[e]!);
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Bundled fonts to borrow a missing character from, closest in style first. */
const BORROW_ORDER = ["Virgil", "Excalifont", "Comic Shanns", "Liberation Sans", "Nunito", "Cascadia", "Lilita One"];
const ttfPath = (f: FontFile) => fileURLToPath(new URL(f.file.replace(/\.woff2$/, ".ttf"), FONT_DIR));
const faces = new Map<string, Face>();
const face = (f: FontFile) => faces.get(f.file) ?? faces.set(f.file, loadFace(ttfPath(f))).get(f.file)!;

/** The bundled font file to draw a character with: the family's own files first, then any other. */
function fontFor(family: string, cp: number): FontFile | null {
  const own = fonts().filter((f) => f.family === family);
  const others = fonts()
    .filter((f) => f.family !== family)
    .sort((a, b) => BORROW_ORDER.indexOf(a.family) - BORROW_ORDER.indexOf(b.family));
  return [...own, ...others].find((f) => face(f).has(cp)) ?? null;
}

/** Rough advance (em) of a character no bundled font has: wide for CJK and emoji. */
function guessAdvance(cp: number) {
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || cp >= 0x1f000;
  return wide ? 1 : 0.8;
}

const setAttr = (attrs: string, name: string, value: string | number) =>
  new RegExp(` ${name}="[^"]*"`).test(attrs) ? attrs.replace(new RegExp(` ${name}="[^"]*"`), ` ${name}="${value}"`) : `${attrs} ${name}="${value}"`;

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * Point each run of text at a bundled font file that has its glyphs, for resvg. resvg matches fonts
 * by internal name (the build named Excalidraw's per-script files "Excalifont", "Excalifont 2"…),
 * and draws a whole <text> in one font: whichever single font covers it, or a fallback font if a
 * character is missing. So a line needing several fonts is split into separately placed <text>s,
 * measured from the fonts' own advance widths. Another bundled family lends glyphs the text's own
 * lacks (e.g. "→" from Comic Shanns); characters none has (CJK) are left to a system font.
 * resvg can't draw color emoji fonts, so emoji are left out, keeping their space.
 */
function useTtfFamilies(svg: string) {
  return svg.replace(/<text([^>]*?) font-family="([^"]*)"([^>]*)>([^<]*)<\/text>/g, (_, pre: string, list: string, post: string, body: string) => {
    let family = list.split(",")[0].trim();
    // Helvetica (frame titles) isn't bundled: Liberation Sans has the same metrics.
    if (family === "Helvetica") family = "Liberation Sans";
    const attrs = `${pre}${post} xml:space="preserve"`;
    const runs: { font: FontFile | null; emoji: boolean; text: string }[] = [];
    for (const ch of unescapeXml(body)) {
      const cp = ch.codePointAt(0)!;
      const last = runs.at(-1);
      const joiner = cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1f3fb && cp <= 0x1f3ff);
      // Spaces and joiners stay in the current run.
      if (last && (ch === " " || joiner)) {
        last.text += ch;
        continue;
      }
      const emoji = EMOJI.test(ch) && cp > 0xff;
      const font = emoji ? null : fontFor(family, cp);
      if (last && last.font === font && last.emoji === emoji) last.text += ch;
      else runs.push({ font, emoji, text: ch });
    }
    const fontName = (r: (typeof runs)[number]) => r.font?.ttfFamily ?? family;
    if (runs.length === 1 && !runs[0].emoji) return `<text${attrs} font-family="${fontName(runs[0])}">${body}</text>`;
    if (!runs.length || / direction="rtl"/.test(attrs)) return `<text${attrs} font-family="${family}">${body}</text>`;
    const size = parseFloat(/font-size="([\d.]+)/.exec(attrs)?.[1] ?? "20");
    const x = parseFloat(/ x="([-\d.]+)"/.exec(attrs)?.[1] ?? "0");
    const anchor = / text-anchor="(\w+)"/.exec(attrs)?.[1] ?? "start";
    const widths = runs.map((r) => [...r.text].reduce((w, ch) => w + (r.font ? face(r.font).advance(ch.codePointAt(0)!) : guessAdvance(ch.codePointAt(0)!)), 0) * size);
    const total = widths.reduce((a, b) => a + b, 0);
    let at = anchor === "middle" ? x - total / 2 : anchor === "end" ? x - total : x;
    return runs
      .map((r, i) => {
        const a = setAttr(setAttr(attrs, "x", Math.round(at * 100) / 100), "text-anchor", "start");
        at += widths[i];
        return r.emoji ? "" : `<text${a} font-family="${fontName(r)}">${escapeXml(r.text)}</text>`;
      })
      .join("");
  });
}

async function rasterize(svg: string, width: number) {
  const { Resvg } = await import("@resvg/resvg-js");
  svg = useTtfFamilies(svg);
  const fontFiles = fonts().map(ttfPath);
  const png = new Resvg(svg, {
    fitTo: { mode: "width", value: Math.max(1, Math.round(width)) },
    // System fonts cover what Excalidraw's own fonts don't (CJK, emoji); Helvetica falls back to Liberation Sans.
    font: { fontFiles, loadSystemFonts: true, defaultFontFamily: "Liberation Sans", sansSerifFamily: "Liberation Sans" },
    imageRendering: 0,
    shapeRendering: 2,
    textRendering: 1,
  }).render();
  return { data: png.asPng(), width: png.width, height: png.height };
}

function outputPath(requested: string | undefined, title: string, format: "png" | "svg") {
  if (requested) {
    const p = resolve(requested);
    return extname(p).toLowerCase() === `.${format}` ? p : `${p}.${format}`;
  }
  const base = (title || "board").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").trim() || "board";
  let p = resolve(`${base}.${format}`);
  for (let n = 2; existsSync(p); n++) p = resolve(`${base}-${n}.${format}`);
  return p;
}

export async function exportImage(scene: Scene, args: ExportArgs) {
  const format = args.format ?? "png";
  const elements = pickElements(scene, args);
  if (!elements.length) throw new ExportError("Nothing to export: the board is empty.");
  const files = Object.fromEntries(scene.files.map((f) => [f.id, f]));
  const background = args.background !== false;
  const scale = args.scale ?? 2;
  const svgOpts = { background, backgroundColor: "#ffffff", fontCss: fontCss(elements) };
  const { svg, width, height } = exportSvg(elements, files, { ...svgOpts, scale: format === "svg" ? 1 : scale });

  const path = outputPath(args.path, scene.title ?? "", format);
  mkdirSync(dirname(path), { recursive: true });
  let size: { width: number; height: number };
  let bytes: number;
  if (format === "svg") {
    writeFileSync(path, svg);
    size = { width: Math.round(width), height: Math.round(height) };
    bytes = Buffer.byteLength(svg);
  } else {
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    if (w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_AREA)
      throw new ExportError(`${w}×${h} px is too large (max ${MAX_SIDE} px per side). Use a smaller scale, or export fewer diagrams.`);
    const png = await rasterize(svg, w);
    writeFileSync(path, png.data);
    size = { width: png.width, height: png.height };
    bytes = png.data.length;
  }

  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
    { type: "text", text: JSON.stringify({ path, format, ...size, bytes, elements: elements.length }, null, 1) },
  ];
  if (args.preview !== false) {
    const fit = Math.min(1, PREVIEW_MAX_SIDE / Math.max(width, height));
    const preview = await rasterize(svg, width * fit);
    content.push({ type: "image", data: Buffer.from(preview.data).toString("base64"), mimeType: "image/png" });
  }
  return { content };
}
