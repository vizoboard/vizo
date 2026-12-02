/**
 * Excalidraw scene → standalone SVG, without a browser.
 *
 * A port of Excalidraw 0.18's own SVG export (exportToSvg / renderElementToSvg / Shape.ts), using the
 * same roughjs and perfect-freehand settings and each element's seed, so strokes come out the same
 * as in the editor. Used by the vizo-mcp proxy, which rasterises the result for PNG.
 *
 * Portions ported from Excalidraw (https://github.com/excalidraw/excalidraw),
 * Copyright (c) 2020 Excalidraw, MIT License. See THIRD_PARTY_NOTICES.md at the repository root.
 */
import { RoughGenerator } from "roughjs/bin/generator";
import type { Drawable, Options, OpSet } from "roughjs/bin/core";
import { getStroke } from "perfect-freehand";
import type { El } from "../elements";

export interface ExportFile {
  id: string;
  mimeType: string;
  dataURL: string;
}

export interface SvgExportOptions {
  /** Fill the image with the board background (default true). */
  background?: boolean;
  backgroundColor?: string;
  /** Space around the content in scene px (default 10, like Excalidraw). */
  padding?: number;
  /** Multiplies the width/height attributes; the viewBox stays in scene px. */
  scale?: number;
  /** @font-face rules to embed, from fontFaceCss() or similar. */
  fontCss?: string;
}

export interface SvgExport {
  svg: string;
  /** Size in scene px (before `scale`). */
  width: number;
  height: number;
}

// ------------------------------------------------------------------ fonts
/** Excalidraw FONT_FAMILY ids → CSS family name. */
export const FONT_FAMILY: Record<number, string> = {
  1: "Virgil",
  2: "Helvetica",
  3: "Cascadia",
  5: "Excalifont",
  6: "Nunito",
  7: "Lilita One",
  8: "Comic Shanns",
  9: "Liberation Sans",
};
const METRICS: Record<number, { unitsPerEm: number; ascender: number; descender: number }> = {
  1: { unitsPerEm: 1000, ascender: 886, descender: -374 },
  2: { unitsPerEm: 2048, ascender: 1577, descender: -471 },
  3: { unitsPerEm: 2048, ascender: 1900, descender: -480 },
  5: { unitsPerEm: 1000, ascender: 886, descender: -374 },
  6: { unitsPerEm: 1000, ascender: 1011, descender: -353 },
  7: { unitsPerEm: 1000, ascender: 923, descender: -220 },
  8: { unitsPerEm: 1000, ascender: 750, descender: -250 },
  9: { unitsPerEm: 2048, ascender: 1854, descender: -434 },
};
const fontFamilyCss = (id: number) => {
  const name = FONT_FAMILY[id];
  if (!name) return "Segoe UI Emoji";
  return id === 5 ? `${name}, Xiaolai, Segoe UI Emoji` : `${name}, Segoe UI Emoji`;
};
/** Font family ids the given elements draw text with (frame names use Helvetica). */
export function fontsUsed(elements: readonly El[]): Set<number> {
  const s = new Set<number>();
  for (const e of elements) {
    if (e.type === "text") s.add(e.fontFamily ?? 5);
    if (e.type === "frame" || e.type === "magicframe") s.add(2);
  }
  return s;
}

// ------------------------------------------------------------------ geometry
type P = [number, number];
const DECIMALS = 2;
const r2 = (n: number) => Math.round(n * 100) / 100;
const rotate = ([x, y]: P, [cx, cy]: P, a: number): P => [
  (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a) + cx,
  (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a) + cy,
];
const isLinear = (e: El) => e.type === "arrow" || e.type === "line";
const isFrame = (e: El) => e.type === "frame" || e.type === "magicframe";
const isTransparent = (c?: string) => !c || c === "transparent" || (c.length === 5 && c.endsWith("0")) || (c.length === 9 && c.endsWith("00"));

/** Unrotated bounds relative to the element origin. */
function localBounds(e: El): [number, number, number, number] {
  if ((isLinear(e) || e.type === "freedraw") && e.points?.length) {
    const xs = e.points.map((p: P) => p[0]);
    const ys = e.points.map((p: P) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  return [0, 0, e.width, e.height];
}

/** Scene-space bounds including rotation (like Excalidraw's getElementBounds). */
function elementBounds(e: El): [number, number, number, number] {
  const [x1, y1, x2, y2] = localBounds(e);
  const c: P = [e.x + (x1 + x2) / 2, e.y + (y1 + y2) / 2];
  const pts: P[] =
    (isLinear(e) || e.type === "freedraw") && e.points?.length
      ? e.points.map((p: P) => [e.x + p[0], e.y + p[1]] as P)
      : [
          [e.x + x1, e.y + y1],
          [e.x + x2, e.y + y1],
          [e.x + x2, e.y + y2],
          [e.x + x1, e.y + y2],
        ];
  const r = e.angle ? pts.map((p) => rotate(p, c, e.angle)) : pts;
  return [Math.min(...r.map((p) => p[0])), Math.min(...r.map((p) => p[1])), Math.max(...r.map((p) => p[0])), Math.max(...r.map((p) => p[1]))];
}

// ------------------------------------------------------------------ rough shapes (Excalidraw Shape.ts)
const gen = new RoughGenerator();
const DEFAULT_PROPORTIONAL_RADIUS = 0.25;
const DEFAULT_ADAPTIVE_RADIUS = 32;

function cornerRadius(x: number, e: El) {
  const t = e.roundness?.type;
  if (t === 2 || t === 1) return x * DEFAULT_PROPORTIONAL_RADIUS;
  if (t === 3) {
    const fixed = e.roundness?.value ?? DEFAULT_ADAPTIVE_RADIUS;
    return x <= fixed / DEFAULT_PROPORTIONAL_RADIUS ? x * DEFAULT_PROPORTIONAL_RADIUS : fixed;
  }
  return 0;
}

const isPathALoop = (points: P[]) => points.length >= 3 && Math.hypot(points[0][0] - points.at(-1)![0], points[0][1] - points.at(-1)![1]) <= 8;

function adjustRoughness(e: El) {
  const max = Math.max(e.width, e.height);
  const min = Math.min(e.width, e.height);
  const roundable = e.type === "rectangle" || e.type === "diamond" || isLinear(e);
  if ((min >= 20 && max >= 50) || (min >= 15 && !!e.roundness && roundable) || (isLinear(e) && max >= 50)) return e.roughness;
  return Math.min(e.roughness / (max < 10 ? 3 : 2), 2.5);
}

function roughOptions(e: El, continuousPath = false): Options {
  const sw = e.strokeWidth ?? 2;
  const o: Options = {
    seed: e.seed,
    strokeLineDash: e.strokeStyle === "dashed" ? [8, 8 + sw] : e.strokeStyle === "dotted" ? [1.5, 6 + sw] : undefined,
    disableMultiStroke: e.strokeStyle !== "solid",
    strokeWidth: e.strokeStyle !== "solid" ? sw + 0.5 : sw,
    fillWeight: sw / 2,
    hachureGap: sw * 4,
    roughness: adjustRoughness(e),
    stroke: e.strokeColor,
    preserveVertices: continuousPath || e.roughness < 2,
    fixedDecimalPlaceDigits: DECIMALS,
  };
  if (e.type === "rectangle" || e.type === "diamond" || e.type === "ellipse") {
    o.fillStyle = e.fillStyle;
    o.fill = isTransparent(e.backgroundColor) ? undefined : e.backgroundColor;
    if (e.type === "ellipse") o.curveFitting = 1;
  } else if ((e.type === "line" || e.type === "freedraw") && isPathALoop(e.points ?? [])) {
    o.fillStyle = e.fillStyle;
    o.fill = e.backgroundColor === "transparent" ? undefined : e.backgroundColor;
  }
  return o;
}

function diamondPoints(e: El) {
  const topX = Math.floor(e.width / 2) + 1;
  const rightY = Math.floor(e.height / 2) + 1;
  return [topX, 0, e.width, rightY, topX, e.height, 0, rightY];
}

function elbowPath(points: P[], radius: number) {
  const sub: P[] = [];
  const horizontal = (a: P, b: P) => Math.abs(a[0] - b[0]) >= Math.abs(a[1] - b[1]);
  for (let i = 1; i < points.length - 1; i++) {
    const [prev, p, next] = [points[i - 1], points[i], points[i + 1]];
    const corner = Math.min(radius, Math.hypot(p[0] - next[0], p[1] - next[1]) / 2, Math.hypot(p[0] - prev[0], p[1] - prev[1]) / 2);
    if (horizontal(p, prev)) sub.push(prev[0] < p[0] ? [p[0] - corner, p[1]] : [p[0] + corner, p[1]]);
    else sub.push(prev[1] < p[1] ? [p[0], p[1] - corner] : [p[0], p[1] + corner]);
    sub.push(p);
    if (horizontal(next, p)) sub.push(next[0] < p[0] ? [p[0] - corner, p[1]] : [p[0] + corner, p[1]]);
    else sub.push(next[1] < p[1] ? [p[0], p[1] - corner] : [p[0], p[1] + corner]);
  }
  const d = [`M ${points[0][0]} ${points[0][1]}`];
  for (let i = 0; i < sub.length; i += 3) d.push(`L ${sub[i][0]} ${sub[i][1]}`, `Q ${sub[i + 1][0]} ${sub[i + 1][1]}, ${sub[i + 2][0]} ${sub[i + 2][1]}`);
  d.push(`L ${points.at(-1)![0]} ${points.at(-1)![1]}`);
  return d.join(" ");
}

function arrowheadSize(a: string) {
  if (a === "arrow") return 25;
  if (a === "diamond" || a === "diamond_outline") return 12;
  if (a.startsWith("crowfoot")) return 20;
  return 15;
}
const arrowheadAngle = (a: string) => (a === "bar" ? 90 : a === "arrow" ? 20 : 25);

function curveOps(shape: Drawable) {
  return (shape.sets.find((s) => s.type === "path") ?? shape.sets[0]).ops;
}

function arrowheadPoints(e: El, shape: Drawable, position: "start" | "end", head: string): number[] | null {
  const ops = curveOps(shape);
  if (ops.length < 2) return null;
  const index = position === "start" ? 1 : ops.length - 1;
  const data = ops[index].data;
  if (data.length !== 6) return null;
  const p3: P = [data[4], data[5]];
  const p2: P = [data[2], data[3]];
  const p1: P = [data[0], data[1]];
  const prev = ops[index - 1];
  let p0: P = [0, 0];
  if (prev.op === "move") p0 = [prev.data[0], prev.data[1]];
  else if (prev.op === "bcurveTo") p0 = [prev.data[4], prev.data[5]];
  const eq = (t: number, i: 0 | 1) => (1 - t) ** 3 * p3[i] + 3 * t * (1 - t) ** 2 * p2[i] + 3 * t ** 2 * (1 - t) * p1[i] + p0[i] * t ** 3;
  const [x2, y2] = position === "start" ? p0 : p3;
  const [x1, y1] = [eq(0.3, 0), eq(0.3, 1)];
  const dist = Math.hypot(x2 - x1, y2 - y1);
  const nx = (x2 - x1) / dist;
  const ny = (y2 - y1) / dist;
  const pts: P[] = e.points;
  const [cx, cy] = position === "end" ? pts.at(-1)! : pts[0];
  const [px, py] = pts.length > 1 ? (position === "end" ? pts.at(-2)! : pts[1]) : [0, 0];
  const length = Math.hypot(cx - px, cy - py);
  const minSize = Math.min(arrowheadSize(head), length * (head === "diamond" || head === "diamond_outline" ? 0.25 : 0.5));
  const xs = x2 - nx * minSize;
  const ys = y2 - ny * minSize;
  if (head === "dot" || head === "circle" || head === "circle_outline") return [x2, y2, Math.hypot(ys - y2, xs - x2) + (e.strokeWidth ?? 2) - 2];
  const angle = (arrowheadAngle(head) * Math.PI) / 180;
  if (head === "crowfoot_many" || head === "crowfoot_one_or_many") {
    const [x3, y3] = rotate([x2, y2], [xs, ys], -angle);
    const [x4, y4] = rotate([x2, y2], [xs, ys], angle);
    return [xs, ys, x3, y3, x4, y4];
  }
  const [x3, y3] = rotate([xs, ys], [x2, y2], -angle);
  const [x4, y4] = rotate([xs, ys], [x2, y2], angle);
  if (head === "diamond" || head === "diamond_outline") {
    let o: P;
    if (position === "start") {
      const [qx, qy] = pts.length > 1 ? pts[1] : [0, 0];
      o = rotate([x2 + minSize * 2, y2], [x2, y2], Math.atan2(qy - y2, qx - x2));
    } else {
      const [qx, qy] = pts.length > 1 ? pts.at(-2)! : [0, 0];
      o = rotate([x2 - minSize * 2, y2], [x2, y2], Math.atan2(y2 - qy, x2 - qx));
    }
    return [x2, y2, x3, y3, o[0], o[1], x4, y4];
  }
  return [x2, y2, x3, y3, x4, y4];
}

function arrowheadShapes(e: El, shape: Drawable, position: "start" | "end", head: string, options: Options, bg: string): Drawable[] {
  const pts = arrowheadPoints(e, shape, position, head);
  if (!pts) return [];
  const o: Options = { ...options };
  switch (head) {
    case "dot":
    case "circle":
    case "circle_outline": {
      delete o.strokeLineDash;
      return [gen.circle(pts[0], pts[1], pts[2], { ...o, fill: head === "circle_outline" ? bg : e.strokeColor, fillStyle: "solid", stroke: e.strokeColor, roughness: Math.min(0.5, o.roughness || 0) })];
    }
    case "triangle":
    case "triangle_outline": {
      delete o.strokeLineDash;
      const [x, y, x2, y2, x3, y3] = pts;
      return [gen.polygon([[x, y], [x2, y2], [x3, y3], [x, y]], { ...o, fill: head === "triangle_outline" ? bg : e.strokeColor, fillStyle: "solid", roughness: Math.min(1, o.roughness || 0) })];
    }
    case "diamond":
    case "diamond_outline": {
      delete o.strokeLineDash;
      const [x, y, x2, y2, x3, y3, x4, y4] = pts;
      return [gen.polygon([[x, y], [x2, y2], [x3, y3], [x4, y4], [x, y]], { ...o, fill: head === "diamond_outline" ? bg : e.strokeColor, fillStyle: "solid", roughness: Math.min(1, o.roughness || 0) })];
    }
    case "crowfoot_one": {
      const [, , x3, y3, x4, y4] = pts;
      return [gen.line(x3, y3, x4, y4, o)];
    }
    default: {
      const [, , x3, y3, x4, y4] = pts;
      const [x2, y2] = [pts[0], pts[1]];
      if (e.strokeStyle === "dotted") o.strokeLineDash = [1.5, 6 + (e.strokeWidth ?? 2) - 1 - 1];
      else delete o.strokeLineDash;
      o.roughness = Math.min(1, o.roughness || 0);
      const out = [gen.line(x3, y3, x2, y2, o), gen.line(x4, y4, x2, y2, o)];
      if (head === "crowfoot_one_or_many") out.push(...arrowheadShapes(e, shape, position, "crowfoot_one", options, bg));
      return out;
    }
  }
}

function shapeOf(e: El, bg: string): Drawable[] {
  switch (e.type) {
    case "rectangle": {
      if (e.roundness) {
        const { width: w, height: h } = e;
        const r = cornerRadius(Math.min(w, h), e);
        return [gen.path(`M ${r} 0 L ${w - r} 0 Q ${w} 0, ${w} ${r} L ${w} ${h - r} Q ${w} ${h}, ${w - r} ${h} L ${r} ${h} Q 0 ${h}, 0 ${h - r} L 0 ${r} Q 0 0, ${r} 0`, roughOptions(e, true))];
      }
      return [gen.rectangle(0, 0, e.width, e.height, roughOptions(e))];
    }
    case "diamond": {
      const [tX, tY, rX, rY, bX, bY, lX, lY] = diamondPoints(e);
      if (e.roundness) {
        const v = cornerRadius(Math.abs(tX - lX), e);
        const h = cornerRadius(Math.abs(rY - tY), e);
        return [
          gen.path(
            `M ${tX + v} ${tY + h} L ${rX - v} ${rY - h} C ${rX} ${rY}, ${rX} ${rY}, ${rX - v} ${rY + h} L ${bX + v} ${bY - h} C ${bX} ${bY}, ${bX} ${bY}, ${bX - v} ${bY - h} L ${lX + v} ${lY + h} C ${lX} ${lY}, ${lX} ${lY}, ${lX + v} ${lY - h} L ${tX - v} ${tY + h} C ${tX} ${tY}, ${tX} ${tY}, ${tX + v} ${tY + h}`,
            roughOptions(e, true),
          ),
        ];
      }
      return [gen.polygon([[tX, tY], [rX, rY], [bX, bY], [lX, lY]], roughOptions(e))];
    }
    case "ellipse":
      return [gen.ellipse(e.width / 2, e.height / 2, e.width, e.height, roughOptions(e))];
    case "line":
    case "arrow": {
      const o = roughOptions(e);
      const points: P[] = e.points?.length ? e.points : [[0, 0]];
      let shapes: Drawable[];
      if (e.elbowed) shapes = [gen.path(elbowPath(points, 16), roughOptions(e, true))];
      else if (!e.roundness) shapes = [o.fill ? gen.polygon(points, o) : gen.linearPath(points, o)];
      else shapes = [gen.curve(points, o)];
      if (e.type === "arrow" && shapes.length) {
        const { startArrowhead = null, endArrowhead = "arrow" } = e;
        if (startArrowhead) shapes.push(...arrowheadShapes(e, shapes[0], "start", startArrowhead, o, bg));
        if (endArrowhead) shapes.push(...arrowheadShapes(e, shapes[0], "end", endArrowhead, o, bg));
      }
      return shapes;
    }
    case "freedraw":
      return isPathALoop(e.points ?? []) ? [gen.curve(e.points, { ...roughOptions(e), stroke: "none" })] : [];
    default:
      return [];
  }
}

// ------------------------------------------------------------------ SVG writing
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const attrs = (a: Record<string, string | number | undefined | null>) =>
  Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => ` ${k}="${esc(String(v))}"`)
    .join("");

/** One rough Drawable as an SVG <g>, the same way roughjs' RoughSVG.draw builds it. */
function drawableToSvg(d: Drawable, extra: Record<string, string | number | undefined> = {}) {
  const o = d.options;
  const parts = d.sets.map((set: OpSet) => {
    const path = gen.opsToPath(set, DECIMALS);
    if (set.type === "path")
      return `<path${attrs({ d: path, stroke: o.stroke, "stroke-width": o.strokeWidth, fill: "none", "stroke-dasharray": o.strokeLineDash?.join(" ") })}/>`;
    if (set.type === "fillPath")
      return `<path${attrs({ d: path, stroke: "none", "stroke-width": 0, fill: o.fill, "fill-rule": d.shape === "curve" || d.shape === "polygon" ? "evenodd" : undefined })}/>`;
    const fw = o.fillWeight < 0 ? o.strokeWidth / 2 : o.fillWeight;
    return `<path${attrs({ d: path, stroke: o.fill, "stroke-width": fw, fill: "none", "stroke-dasharray": o.fillLineDash?.join(" ") })}/>`;
  });
  return `<g${attrs(extra)}>${parts.join("")}</g>`;
}

/** perfect-freehand outline → SVG path (Excalidraw's getSvgPathFromStroke). */
function freedrawPath(e: El) {
  const pts: number[][] = e.simulatePressure
    ? e.points
    : e.points?.length
      ? e.points.map(([x, y]: P, i: number) => [x, y, e.pressures?.[i] ?? 0.5])
      : [[0, 0, 0.5]];
  const outline = getStroke(pts, {
    simulatePressure: e.simulatePressure,
    size: (e.strokeWidth ?? 2) * 4.25,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.5,
    easing: (t) => Math.sin((t * Math.PI) / 2),
    last: !!e.lastCommittedPoint,
  });
  if (!outline.length) return "";
  const med = (a: number[], b: number[]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const d: (string | number[])[] = ["M", outline[0], "Q"];
  outline.forEach((p, i) => {
    if (i === outline.length - 1) d.push(p, med(p, outline[0]), "L", outline[0], "Z");
    else d.push(p, med(p, outline[i + 1]));
  });
  return d.map((x) => (typeof x === "string" ? x : `${r2(x[0])},${r2(x[1])}`)).join(" ");
}

const RTL = /[֐-߿יִ-﷽ﹰ-ﻼ]/;

function textSvg(e: El, transform: string, opacity: number) {
  const lines = String(e.text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const lineHeightPx = e.fontSize * (e.lineHeight ?? 1.25);
  const m = METRICS[e.fontFamily] ?? METRICS[1];
  const em = e.fontSize / m.unitsPerEm;
  const verticalOffset = em * m.ascender + (lineHeightPx - em * m.ascender + em * m.descender) / 2;
  const hOffset = e.textAlign === "center" ? e.width / 2 : e.textAlign === "right" ? e.width : 0;
  const direction = RTL.test(e.text ?? "") ? "rtl" : "ltr";
  const anchor = e.textAlign === "center" ? "middle" : e.textAlign === "right" || direction === "rtl" ? "end" : "start";
  const body = lines
    .map(
      (l, i) =>
        `<text${attrs({
          x: r2(hOffset),
          y: r2(i * lineHeightPx + verticalOffset),
          "font-family": fontFamilyCss(e.fontFamily),
          "font-size": `${e.fontSize}px`,
          fill: e.strokeColor,
          "text-anchor": anchor,
          style: "white-space: pre;",
          direction,
          "dominant-baseline": "alphabetic",
        })}>${esc(l)}</text>`,
    )
    .join("");
  return `<g${attrs({ transform, "stroke-opacity": opacity !== 1 ? opacity : undefined, "fill-opacity": opacity !== 1 ? opacity : undefined })}>${body}</g>`;
}

/** Frame name, drawn above the frame like Excalidraw's addFrameLabelsAsTextElements. */
function frameLabel(f: El): El {
  const fontSize = 14;
  const height = fontSize * 1.25;
  const name = f.name ?? (f.type === "magicframe" ? "AI Frame" : "Frame");
  // Truncate to the frame width (approximate Helvetica advance ≈ 0.55em).
  const maxChars = Math.max(1, Math.floor(f.width / (fontSize * 0.55)));
  const text = name.length > maxChars ? `${name.slice(0, Math.max(1, maxChars - 1))}…` : name;
  return {
    id: `${f.id}.label`,
    type: "text",
    x: f.x,
    y: f.y - 3 - height,
    width: Math.min(f.width, text.length * fontSize * 0.55),
    height,
    angle: 0,
    text,
    fontSize,
    fontFamily: 2,
    lineHeight: 1.25,
    textAlign: "left",
    strokeColor: "#999999",
    opacity: 100,
    version: 1,
    versionNonce: 0,
    isDeleted: false,
  };
}

/** Render elements (already filtered to what should be exported) as a standalone SVG. */
export function exportSvg(input: readonly El[], files: Record<string, ExportFile>, opts: SvgExportOptions = {}): SvgExport {
  const bgColor = opts.backgroundColor ?? "#ffffff";
  const padding = opts.padding ?? 10;
  // Paint in z-order: fractional indices compare as plain strings.
  const live = input
    .filter((e) => !e.isDeleted)
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.index && b.e.index ? (a.e.index < b.e.index ? -1 : a.e.index > b.e.index ? 1 : 0) : a.i - b.i))
    .map((x) => x.e);
  const byId = new Map(live.map((e) => [e.id, e]));
  const frames = live.filter(isFrame);
  const elements: El[] = [];
  for (const e of live) {
    if (isFrame(e)) elements.push(frameLabel(e));
    elements.push(e);
  }

  // Canvas size from root elements (frame children are clipped to their frame).
  const roots = elements.filter((e) => isFrame(e) || !e.frameId || !byId.has(e.frameId));
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const e of roots) {
    const [a, b, c, d] = elementBounds(e);
    minX = Math.min(minX, a);
    minY = Math.min(minY, b);
    maxX = Math.max(maxX, c);
    maxY = Math.max(maxY, d);
  }
  if (!Number.isFinite(minX)) [minX, minY, maxX, maxY] = [0, 0, 0, 0];
  const width = maxX - minX + padding * 2;
  const height = maxY - minY + padding * 2;
  const ox = -minX + padding;
  const oy = -minY + padding;
  const scale = opts.scale ?? 1;

  const defs: string[] = [];
  const body: string[] = [];
  const clipIds = new Map<string, string>();
  frames.forEach((f, i) => {
    const id = `frame-clip-${i}`;
    clipIds.set(f.id, id);
    const [x1, , x2] = localBounds(f);
    const cx = (x2 - x1) / 2;
    const cy = f.height / 2;
    defs.push(`<clipPath id="${id}"><rect${attrs({ transform: `translate(${r2(f.x + ox)} ${r2(f.y + oy)}) rotate(${f.angle ?? 0} ${cx} ${cy})`, width: f.width, height: f.height, rx: 8, ry: 8 })}/></clipPath>`);
  });
  const clip = (e: El, svg: string) => {
    const id = e.frameId && clipIds.get(e.frameId);
    return id ? `<g clip-path="url(#${id})">${svg}</g>` : svg;
  };
  const imageSymbols = new Set<string>();

  const render = (e: El) => {
    const [x1, y1, x2, y2] = localBounds(e);
    const cx = (x2 - x1) / 2 + x1;
    const cy = (y2 - y1) / 2 + y1;
    const deg = (180 * (e.angle ?? 0)) / Math.PI;
    let tx = e.x + ox;
    let ty = e.y + oy;
    const frame = e.frameId ? byId.get(e.frameId) : undefined;
    const opacity = ((frame?.opacity ?? 100) * (e.opacity ?? 100)) / 10000;
    const op = opacity !== 1 ? { "stroke-opacity": opacity, "fill-opacity": opacity } : {};
    const transform = () => `translate(${r2(tx)} ${r2(ty)}) rotate(${r2(deg)} ${r2(cx)} ${r2(cy)})`;

    switch (e.type) {
      case "rectangle":
      case "diamond":
      case "ellipse": {
        const [shape] = shapeOf(e, bgColor);
        body.push(clip(e, drawableToSvg(shape, { ...op, "stroke-linecap": "round", transform: transform() })));
        return;
      }
      case "line":
      case "arrow": {
        const label = e.boundElements?.find((b: { type: string }) => b.type === "text");
        const t = label && byId.get(label.id);
        let mask = "";
        if (t) {
          mask = `<mask id="mask-${esc(e.id)}"><rect x="0" y="0" fill="#fff" width="${r2(e.width + 100 + tx)}" height="${r2(e.height + 100 + ty)}"/><rect fill="#000" x="${r2(tx + t.x - e.x)}" y="${r2(ty + t.y - e.y)}" width="${r2(t.width)}" height="${r2(t.height)}" opacity="1"/></mask>`;
        }
        const loopFill = e.type === "line" && isPathALoop(e.points ?? []) && e.backgroundColor !== "transparent" ? { "fill-rule": "evenodd" } : {};
        const g = shapeOf(e, bgColor)
          .map((s) => drawableToSvg(s, { ...op, ...loopFill, transform: transform() }))
          .join("");
        body.push(clip(e, `<g${attrs({ mask: t ? `url(#mask-${e.id})` : undefined, "stroke-linecap": "round" })}>${g}</g>${mask}`));
        return;
      }
      case "freedraw": {
        const [fill] = shapeOf(e, bgColor);
        const path = `<path fill="${esc(e.strokeColor)}" d="${freedrawPath(e)}"/>`;
        const inner = fill ? drawableToSvg(fill).replace(/<\/g>$/, `${path}</g>`) : `<g>${path}</g>`;
        body.push(clip(e, inner.replace(/^<g/, `<g${attrs({ ...op, transform: transform(), stroke: "none" })}`)));
        return;
      }
      case "image": {
        const file = e.fileId && files[e.fileId];
        if (!file) return;
        const symbolId = `image-${file.id}`;
        if (!imageSymbols.has(symbolId)) {
          imageSymbols.add(symbolId);
          // A unit viewBox stretches the picture to each <use>'s size. (Excalidraw's own export uses
          // width="100%" instead, which resvg resolves against the whole image, not the <use>.)
          defs.unshift(`<symbol id="${esc(symbolId)}" viewBox="0 0 1 1" preserveAspectRatio="none"><image href="${esc(file.dataURL)}" preserveAspectRatio="none" width="1" height="1"/></symbol>`);
        }
        const flip = e.scale && (e.scale[0] !== 1 || e.scale[1] !== 1) ? `translate(${cx} ${cy}) scale(${e.scale[0]} ${e.scale[1]}) translate(${-cx} ${-cy})` : undefined;
        let g = `<g${attrs({ transform: transform() })}><use${attrs({ href: `#${symbolId}`, width: Math.round(e.width), height: Math.round(e.height), opacity, transform: flip })}/></g>`;
        if (e.roundness) {
          const r = cornerRadius(Math.min(e.width, e.height), e);
          const id = `image-clip-${esc(e.id)}`;
          defs.push(`<clipPath id="${id}"><rect width="${e.width}" height="${e.height}" rx="${r}" ry="${r}"/></clipPath>`);
          g = g.replace(/^<g/, `<g clip-path="url(#${id})"`);
        }
        body.push(clip(e, g));
        return;
      }
      case "frame":
      case "magicframe":
        body.push(`<rect${attrs({ transform: transform(), width: `${e.width}px`, height: `${e.height}px`, rx: 8, ry: 8, fill: "none", stroke: "#bbb", "stroke-width": 2 })}/>`);
        return;
      case "text": {
        body.push(clip(e, textSvg(e, transform(), opacity)));
        return;
      }
      default: {
        // embeddable / iframe: a grey placeholder box, like Excalidraw's export without embeds.
        if (e.type === "embeddable" || e.type === "iframe") {
          body.push(`<rect${attrs({ transform: transform(), width: e.width, height: e.height, fill: "#d3d3d3", stroke: "#bbb" })}/>`);
        }
      }
    }
  };

  for (const e of elements) {
    // Bound text is drawn right after its container.
    if (e.type === "text" && e.containerId && byId.has(e.containerId)) continue;
    render(e);
    const label = e.boundElements?.find((b: { type: string }) => b.type === "text");
    const t = label && byId.get(label.id);
    if (t) render(t);
  }

  const style = opts.fontCss ? `<style class="style-fonts">${opts.fontCss}</style>` : "";
  const bg = opts.background !== false ? `<rect x="0" y="0" width="${r2(width)}" height="${r2(height)}" fill="${esc(bgColor)}"/>` : "";
  const svg =
    `<svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r2(width)} ${r2(height)}" width="${r2(width * scale)}" height="${r2(height * scale)}">` +
    `<!-- svg-source:vizo --><defs>${defs.join("")}${style}</defs>${bg}${body.join("")}</svg>`;
  return { svg, width, height };
}
