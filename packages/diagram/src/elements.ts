/**
 * Minimal, DOM-free factory for valid Excalidraw (0.18) elements.
 */
import { FONT_ID, LINE_HEIGHT, measureText, type FontKey } from "./text";
import type { ColorName } from "./schema";

// Excalidraw/open-color shades: [0]=lightest bg … [4]=darkest stroke
export const PALETTE: Record<ColorName | "black", [string, string, string, string, string]> = {
  gray: ["#f8f9fa", "#e9ecef", "#ced4da", "#868e96", "#343a40"],
  red: ["#fff5f5", "#ffc9c9", "#ff8787", "#fa5252", "#e03131"],
  pink: ["#fff0f6", "#fcc2d7", "#f783ac", "#e64980", "#c2255c"],
  grape: ["#f8f0fc", "#eebefa", "#da77f2", "#be4bdb", "#9c36b5"],
  violet: ["#f3f0ff", "#d0bfff", "#9775fa", "#7950f2", "#6741d9"],
  indigo: ["#edf2ff", "#bac8ff", "#748ffc", "#4c6ef5", "#3b5bdb"],
  blue: ["#e7f5ff", "#a5d8ff", "#4dabf7", "#228be6", "#1971c2"],
  cyan: ["#e3fafc", "#99e9f2", "#3bc9db", "#15aabf", "#0c8599"],
  teal: ["#e6fcf5", "#96f2d7", "#38d9a9", "#12b886", "#099268"],
  green: ["#ebfbee", "#b2f2bb", "#69db7c", "#40c057", "#2f9e44"],
  lime: ["#f4fce3", "#d8f5a2", "#a9e34b", "#82c91e", "#66a80f"],
  yellow: ["#fff9db", "#ffec99", "#ffd43b", "#fab005", "#f08c00"],
  orange: ["#fff4e6", "#ffd8a8", "#ffa94d", "#fd7e14", "#e8590c"],
  black: ["#ffffff", "#e9ecef", "#868e96", "#343a40", "#1e1e1e"],
};
export const INK = "#1e1e1e";

export type Point = [number, number];
/** Loose Excalidraw element: the full field set is produced by the factory. */
export type El = {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  index?: string | null;
  frameId?: string | null;
  groupIds?: string[];
  boundElements?: { id: string; type: "arrow" | "text" }[] | null;
  customData?: Record<string, any>;
  [k: string]: any;
};

export interface Look {
  roughness: number;
  font: FontKey;
}
export const LOOKS: Record<"sketch" | "clean", Look> = {
  sketch: { roughness: 1, font: "excalifont" },
  clean: { roughness: 0, font: "nunito" },
};

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2 ** 31;
}
export const randomNonce = () => Math.floor(Math.random() * 2 ** 31);

export function randomId(len = 20): string {
  const abc = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => abc[b % abc.length]).join("");
}

export interface BaseOpts {
  strokeColor?: string;
  backgroundColor?: string;
  strokeWidth?: number;
  strokeStyle?: "solid" | "dashed" | "dotted";
  fillStyle?: "solid" | "hachure" | "cross-hatch" | "zigzag";
  roughness?: number;
  opacity?: number;
  rounded?: boolean;
  groupIds?: string[];
  customData?: Record<string, any>;
  link?: string | null;
}

export function base(id: string, type: string, x: number, y: number, width: number, height: number, o: BaseOpts = {}): El {
  return {
    id,
    type,
    x: round(x),
    y: round(y),
    width: round(width),
    height: round(height),
    angle: 0,
    strokeColor: o.strokeColor ?? INK,
    backgroundColor: o.backgroundColor ?? "transparent",
    fillStyle: o.fillStyle ?? "solid",
    strokeWidth: o.strokeWidth ?? 2,
    strokeStyle: o.strokeStyle ?? "solid",
    roughness: o.roughness ?? 1,
    opacity: o.opacity ?? 100,
    groupIds: o.groupIds ?? [],
    frameId: null,
    index: null,
    roundness: o.rounded ? { type: 3 } : null,
    seed: hashSeed(id),
    version: 1,
    versionNonce: randomNonce(),
    isDeleted: false,
    boundElements: [],
    updated: Date.now(),
    link: o.link ?? null,
    locked: false,
    ...(o.customData ? { customData: o.customData } : {}),
  };
}

export const round = (n: number) => Math.round(n * 100) / 100;

export function shape(
  kind: "rectangle" | "ellipse" | "diamond",
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  o: BaseOpts = {},
): El {
  return base(id, kind, x, y, w, h, { rounded: kind !== "ellipse", ...o });
}

export interface TextOpts extends BaseOpts {
  fontSize?: number;
  font?: FontKey;
  textAlign?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
}

/** Free-standing text whose top-left is (x, y). */
export function text(id: string, x: number, y: number, value: string, o: TextOpts = {}): El {
  const fontSize = o.fontSize ?? 20;
  const font = o.font ?? "excalifont";
  const m = measureText(value, fontSize, font);
  return {
    ...base(id, "text", x, y, m.width, m.height, { ...o, backgroundColor: "transparent" }),
    fontSize,
    fontFamily: FONT_ID[font],
    text: value,
    originalText: value,
    textAlign: o.textAlign ?? "left",
    verticalAlign: o.verticalAlign ?? "top",
    containerId: null,
    autoResize: true,
    lineHeight: LINE_HEIGHT[font],
  };
}

/** Text bound inside a container shape; mutates the container's boundElements. */
export function boundText(container: El, value: string, o: TextOpts = {}): El {
  const t = text(`${container.id}.t`, 0, 0, value, { textAlign: "center", verticalAlign: "middle", ...o });
  t.containerId = container.id;
  t.x = round(container.x + (container.width - t.width) / 2);
  t.y = round(container.y + (container.height - t.height) / 2);
  t.groupIds = container.groupIds ?? [];
  if (container.customData) t.customData = { ...container.customData, role: "label" };
  container.boundElements = [...(container.boundElements ?? []), { id: t.id, type: "text" }];
  return t;
}

/** Container size needed to fit text, honouring Excalidraw's per-shape inner-box rules. */
export function fitContainer(kind: "rectangle" | "ellipse" | "diamond", textW: number, textH: number, padX = 24, padY = 16) {
  const innerW = textW + 10; // BOUND_TEXT_PADDING*2
  const innerH = textH + 10;
  if (kind === "ellipse") return { w: Math.ceil(innerW * Math.SQRT2 + padX), h: Math.ceil(innerH * Math.SQRT2 + padY) };
  if (kind === "diamond") return { w: Math.ceil(innerW * 2 + padX), h: Math.ceil(innerH * 2 + padY) };
  return { w: Math.ceil(innerW + padX * 2), h: Math.ceil(innerH + padY * 2) };
}

export type Arrowhead =
  | "arrow"
  | "bar"
  | "dot"
  | "circle"
  | "circle_outline"
  | "triangle"
  | "triangle_outline"
  | "diamond"
  | "diamond_outline"
  | null;

export interface ArrowOpts extends BaseOpts {
  start?: El | null;
  end?: El | null;
  startArrowhead?: Arrowhead;
  endArrowhead?: Arrowhead;
  elbowed?: boolean;
  curved?: boolean;
  kind?: "arrow" | "line";
}

/** Arrow/line through absolute points; binds to start/end shapes when given. */
export function arrow(id: string, pts: Point[], o: ArrowOpts = {}): El {
  const clean = dedupe(pts);
  const [x0, y0] = clean[0];
  const rel = clean.map(([x, y]) => [round(x - x0), round(y - y0)] as Point);
  const xs = rel.map((p) => p[0]);
  const ys = rel.map((p) => p[1]);
  const width = Math.max(...xs) - Math.min(...xs);
  const height = Math.max(...ys) - Math.min(...ys);
  const type = o.kind ?? "arrow";
  const el: El = {
    ...base(id, type, x0, y0, width, height, o),
    roundness: o.curved ? { type: 2 } : null,
    points: rel,
    lastCommittedPoint: null,
    startBinding: null,
    endBinding: null,
    startArrowhead: o.startArrowhead ?? null,
    endArrowhead: o.endArrowhead === undefined ? (type === "arrow" ? "arrow" : null) : o.endArrowhead,
  };
  if (type === "arrow") el.elbowed = !!o.elbowed;
  if (o.elbowed) {
    el.fixedSegments = null;
    el.startIsSpecial = null;
    el.endIsSpecial = null;
  }
  const bind = (target: El | null | undefined, p: Point) => {
    if (!target) return null;
    target.boundElements = [...(target.boundElements ?? []), { id, type: "arrow" }];
    const b: Record<string, any> = { elementId: target.id, focus: 0, gap: 4 };
    if (o.elbowed) {
      b.fixedPoint = [
        clamp((p[0] - target.x) / (target.width || 1), 0, 1),
        clamp((p[1] - target.y) / (target.height || 1), 0, 1),
      ];
      b.gap = 0;
    }
    return b;
  };
  el.startBinding = bind(o.start, clean[0]);
  el.endBinding = bind(o.end, clean[clean.length - 1]);
  return el;
}

/** Label bound to an arrow, positioned where Excalidraw expects it (middle of the polyline). */
export function arrowLabel(a: El, value: string, o: TextOpts = {}): El {
  const t = text(`${a.id}.t`, 0, 0, value, { textAlign: "center", verticalAlign: "middle", fontSize: 16, ...o });
  const pts = a.points as Point[];
  let mid: Point;
  if (pts.length % 2 === 1) mid = pts[Math.floor(pts.length / 2)];
  else {
    const p = pts[pts.length / 2 - 1];
    const q = pts[pts.length / 2];
    mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  }
  t.containerId = a.id;
  t.x = round(a.x + mid[0] - t.width / 2);
  t.y = round(a.y + mid[1] - t.height / 2);
  t.groupIds = a.groupIds ?? [];
  if (a.customData) t.customData = { ...a.customData, role: "label" };
  a.boundElements = [...(a.boundElements ?? []), { id: t.id, type: "text" }];
  return t;
}

/** An image showing the stored file `fileId` (the board's files map holds its data URL). */
export function image(id: string, x: number, y: number, w: number, h: number, fileId: string, o: BaseOpts = {}): El {
  return {
    ...base(id, "image", x, y, w, h, { strokeColor: "transparent", ...o }),
    fileId,
    status: "saved",
    scale: [1, 1],
    crop: null,
  };
}

/** Scale (w, h) down so the longer side is at most `max`, never up. */
export function fitSize(w: number, h: number, max: number): { width: number; height: number } {
  const k = Math.min(1, max / Math.max(w, h));
  return { width: round(w * k), height: round(h * k) };
}

export function frame(id: string, x: number, y: number, w: number, h: number, name: string | null, o: BaseOpts = {}): El {
  return { ...base(id, "frame", x, y, w, h, { roughness: 0, strokeColor: "#bbb", ...o }), roundness: null, name };
}

function dedupe(pts: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - p[0]) < 0.5 && Math.abs(last[1] - p[1]) < 0.5) continue;
    out.push(p);
  }
  // drop collinear middle points (keeps elbow arrows minimal)
  const res: Point[] = [];
  for (let i = 0; i < out.length; i++) {
    const a = res[res.length - 1];
    const b = out[i];
    const c = out[i + 1];
    if (a && c && ((Math.abs(a[0] - b[0]) < 0.5 && Math.abs(b[0] - c[0]) < 0.5) || (Math.abs(a[1] - b[1]) < 0.5 && Math.abs(b[1] - c[1]) < 0.5)))
      continue;
    res.push(b);
  }
  return res.length >= 2 ? res : [out[0], [out[0][0] + 1, out[0][1]]];
}

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function elementBounds(els: El[]): Bounds | null {
  let b: Bounds | null = null;
  for (const e of els) {
    if (e.isDeleted) continue;
    let x1 = e.x,
      y1 = e.y,
      x2 = e.x + e.width,
      y2 = e.y + e.height;
    if (Array.isArray(e.points) && e.points.length) {
      const xs = e.points.map((p: Point) => e.x + p[0]);
      const ys = e.points.map((p: Point) => e.y + p[1]);
      x1 = Math.min(...xs);
      x2 = Math.max(...xs);
      y1 = Math.min(...ys);
      y2 = Math.max(...ys);
    }
    if (!b) b = { minX: x1, minY: y1, maxX: x2, maxY: y2 };
    else {
      b.minX = Math.min(b.minX, x1);
      b.minY = Math.min(b.minY, y1);
      b.maxX = Math.max(b.maxX, x2);
      b.maxY = Math.max(b.maxY, y2);
    }
  }
  return b;
}

export function translate(els: El[], dx: number, dy: number) {
  for (const e of els) {
    e.x = round(e.x + dx);
    e.y = round(e.y + dy);
  }
}
