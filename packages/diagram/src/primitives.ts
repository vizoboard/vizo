/**
 * Low-level drawing helpers for MCP primitives (shapes, connectors, annotations).
 */
import { z } from "zod";
import {
  arrow,
  arrowLabel,
  boundText,
  elementBounds,
  fitContainer,
  INK,
  PALETTE,
  randomId,
  shape,
  text,
  type El,
  type Point,
} from "./elements";
import { Color } from "./schema";
import { measureText, wrapText, type FontKey } from "./text";

export const Near = z.object({
  elementId: z.string(),
  side: z.enum(["right", "left", "above", "below"]).optional(),
  gap: z.number().min(0).max(1000).optional(),
});

export const ShapeInput = z.object({
  id: z.string().max(64).regex(/^[A-Za-z0-9_.:-]+$/).optional().describe("Optional id to reference later; generated if omitted"),
  type: z.enum(["rectangle", "ellipse", "diamond", "text", "sticky", "code"]),
  text: z.string().max(4000).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().min(10).max(4000).optional(),
  height: z.number().min(10).max(4000).optional(),
  color: Color.optional(),
  fontSize: z.number().min(8).max(96).optional(),
  dashed: z.boolean().optional(),
  near: Near.optional().describe("Place relative to an existing element instead of x/y"),
});
export type ShapeInput = z.infer<typeof ShapeInput>;

export const ConnectInput = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string().max(200).optional(),
  dashed: z.boolean().optional(),
  arrowhead: z.enum(["arrow", "triangle", "none"]).optional(),
  bidirectional: z.boolean().optional(),
  color: Color.optional(),
});
export type ConnectInput = z.infer<typeof ConnectInput>;

const font = (style?: "sketch" | "clean"): FontKey => (style === "clean" ? "nunito" : "excalifont");

export function placeNear(target: El, w: number, h: number, side: "right" | "left" | "above" | "below" = "right", gap = 80) {
  switch (side) {
    case "right":
      return { x: target.x + target.width + gap, y: target.y + target.height / 2 - h / 2 };
    case "left":
      return { x: target.x - gap - w, y: target.y + target.height / 2 - h / 2 };
    case "above":
      return { x: target.x + target.width / 2 - w / 2, y: target.y - gap - h };
    case "below":
      return { x: target.x + target.width / 2 - w / 2, y: target.y + target.height + gap };
  }
}

/** Build elements for one shape input. `lookup` resolves `near` targets. `fallback` = auto position. */
export function buildShape(
  s: ShapeInput,
  lookup: (id: string) => El | undefined,
  fallback: { x: number; y: number },
  style?: "sketch" | "clean",
): El[] {
  const id = s.id ?? `vz-${randomId(12)}`;
  const f = s.type === "code" ? "mono" : font(style);
  const roughness = style === "clean" || s.type === "code" ? 0 : 1;
  const color = PALETTE[s.color ?? (s.type === "sticky" ? "yellow" : s.type === "code" ? "gray" : "blue")];
  const fontSize = s.fontSize ?? (s.type === "code" ? 14 : s.type === "text" ? 20 : 18);
  const customData = { vizo: { role: "shape", ref: id } };

  if (s.type === "text") {
    const t = text(id, 0, 0, s.text ?? "", { fontSize, font: f, strokeColor: s.color ? color[4] : INK, customData });
    const pos = resolvePos(s, t.width, t.height, lookup, fallback);
    t.x = pos.x;
    t.y = pos.y;
    return [t];
  }

  const value = s.text ? (s.type === "code" ? s.text : wrapText(s.text, fontSize, f, s.width ? s.width - 40 : 300)) : "";
  const m = value ? measureText(value, fontSize, f) : { width: 60, height: 20 };
  const kind = s.type === "ellipse" || s.type === "diamond" ? s.type : "rectangle";
  const fit = fitContainer(kind, m.width, m.height, s.type === "code" ? 16 : 24, s.type === "code" ? 12 : 16);
  const w = s.width ?? Math.max(fit.w, s.type === "sticky" ? 180 : 120);
  const h = s.height ?? Math.max(fit.h, s.type === "sticky" ? 120 : 60);
  const pos = resolvePos(s, w, h, lookup, fallback);
  const el = shape(kind, id, pos.x, pos.y, w, h, {
    backgroundColor: s.type === "code" ? PALETTE.gray[0] : color[1],
    strokeColor: s.type === "sticky" ? color[3] : INK,
    strokeStyle: s.dashed ? "dashed" : "solid",
    roughness,
    customData,
  });
  if (!value) return [el];
  return [
    el,
    boundText(el, value, {
      fontSize,
      font: f,
      textAlign: s.type === "code" ? "left" : "center",
      verticalAlign: s.type === "code" ? "top" : "middle",
    }),
  ];
}

function resolvePos(s: ShapeInput, w: number, h: number, lookup: (id: string) => El | undefined, fallback: { x: number; y: number }) {
  if (s.near) {
    const t = lookup(s.near.elementId);
    if (!t) throw new Error(`near.elementId '${s.near.elementId}' not found on the board`);
    return placeNear(t, w, h, s.near.side, s.near.gap);
  }
  if (s.x !== undefined && s.y !== undefined) return { x: s.x, y: s.y };
  return fallback;
}

/** Point where the segment from the element centre towards `target` leaves its bounding shape. */
export function borderPoint(e: El, target: Point, gap = 0): Point {
  const cx = e.x + e.width / 2;
  const cy = e.y + e.height / 2;
  const dx = target[0] - cx;
  const dy = target[1] - cy;
  if (!dx && !dy) return [cx, cy];
  let t: number;
  if (e.type === "ellipse") {
    const a = e.width / 2 + gap,
      b = e.height / 2 + gap;
    t = 1 / Math.sqrt((dx * dx) / (a * a) + (dy * dy) / (b * b));
  } else if (e.type === "diamond") {
    t = 1 / (Math.abs(dx) / (e.width / 2 + gap) + Math.abs(dy) / (e.height / 2 + gap));
  } else {
    t = Math.min((e.width / 2 + gap) / Math.abs(dx || 1e-9), (e.height / 2 + gap) / Math.abs(dy || 1e-9));
  }
  return [cx + dx * t, cy + dy * t];
}

/** Straight bound arrow between two existing elements. Mutates boundElements of both. */
export function buildConnector(c: ConnectInput, from: El, to: El, style?: "sketch" | "clean"): El[] {
  const fc: Point = [from.x + from.width / 2, from.y + from.height / 2];
  const tc: Point = [to.x + to.width / 2, to.y + to.height / 2];
  const head = c.arrowhead === "none" ? null : c.arrowhead === "triangle" ? "triangle" : "arrow";
  const a = arrow(`vz-${randomId(12)}`, [borderPoint(from, tc, 6), borderPoint(to, fc, 6)], {
    start: from,
    end: to,
    endArrowhead: head,
    startArrowhead: c.bidirectional ? head : null,
    strokeStyle: c.dashed ? "dashed" : "solid",
    strokeColor: c.color ? PALETTE[c.color][4] : INK,
    roughness: style === "clean" ? 0 : 1,
    customData: { vizo: { role: "connector", ref: `${from.id}->${to.id}` } },
  });
  return c.label ? [a, arrowLabel(a, c.label, { font: font(style) })] : [a];
}

/** Sticky-note callout next to a target with a dashed pointer arrow. */
export function buildAnnotation(target: El, note: string, side: "right" | "left" | "above" | "below" = "right", style?: "sketch" | "clean"): El[] {
  const [s, t] = buildShape({ type: "sticky", text: note, fontSize: 16 }, () => undefined, { x: 0, y: 0 }, style);
  const pos = placeNear(target, s.width, s.height, side, 90);
  const dx = pos.x - s.x;
  const dy = pos.y - s.y;
  s.x += dx;
  s.y += dy;
  t.x += dx;
  t.y += dy;
  s.customData = { vizo: { role: "annotation", ref: target.id } };
  const sc: Point = [s.x + s.width / 2, s.y + s.height / 2];
  const tc: Point = [target.x + target.width / 2, target.y + target.height / 2];
  const a = arrow(`vz-${randomId(12)}`, [borderPoint(s, tc, 4), borderPoint(target, sc, 8)], {
    start: s,
    end: target,
    strokeStyle: "dashed",
    strokeColor: PALETTE.yellow[4],
    roughness: style === "clean" ? 0 : 1,
    customData: { vizo: { role: "annotation-arrow", ref: target.id } },
  });
  return [s, t, a];
}

/** Auto placement: to the right of current content, top-aligned. */
export function nextFreeOrigin(scene: El[], gap = 200): { x: number; y: number } {
  const b = elementBounds(scene.filter((e) => !e.isDeleted));
  if (!b) return { x: 0, y: 0 };
  return { x: Math.round(b.maxX + gap), y: Math.round(b.minY) };
}
