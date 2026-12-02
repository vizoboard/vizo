import { arrow, boundText, fitContainer, INK, PALETTE, shape, type El, type Look, type Point } from "../elements";
import { measureText, wrapText } from "../text";
import type { ColorName, MindmapSpec, MindNode } from "../schema";

type Ctx = { idPrefix: string; look: Look; cd: (role: string, ref: string) => Record<string, any> };

const BRANCH_COLORS: ColorName[] = ["blue", "green", "orange", "violet", "red", "teal", "yellow", "pink", "cyan", "grape"];
const H_GAP = 90;
const V_GAP = 18;

interface T {
  path: string;
  label: string;
  depth: number;
  color: ColorName;
  w: number;
  h: number;
  children: T[];
  sub: number; // subtree height
  x: number;
  y: number;
}

function build(n: MindNode, ctx: Ctx, depth: number, path: string, color: ColorName): T {
  const fontSize = depth === 0 ? 28 : depth === 1 ? 20 : 16;
  const lbl = wrapText(n.label, fontSize, ctx.look.font, depth === 0 ? 260 : 220);
  const m = measureText(lbl, fontSize, ctx.look.font);
  const fit = fitContainer(depth === 0 ? "ellipse" : "rectangle", m.width, m.height, depth === 0 ? 24 : 12, depth === 0 ? 16 : 6);
  const node: T = {
    path,
    label: lbl,
    depth,
    color: n.color ?? color,
    w: Math.max(fit.w, depth === 0 ? 180 : 80),
    h: Math.max(fit.h, depth === 0 ? 90 : 40),
    children: [],
    sub: 0,
    x: 0,
    y: 0,
  };
  node.children = (n.children ?? []).map((c, i) =>
    build(c, ctx, depth + 1, `${path}.${i}`, depth === 0 ? (c.color ?? BRANCH_COLORS[i % BRANCH_COLORS.length]) : node.color),
  );
  return node;
}

function measureSub(t: T): number {
  const kids = t.children.reduce((s, c) => s + measureSub(c), 0) + Math.max(0, t.children.length - 1) * V_GAP;
  t.sub = Math.max(t.h, kids);
  return t.sub;
}

/** Tidy tree growing in `dir` (+1 right, -1 left); (x,y) = anchor at parent's outer edge. */
function placeSide(kids: T[], parentEdgeX: number, centerY: number, dir: 1 | -1) {
  const total = kids.reduce((s, c) => s + c.sub, 0) + Math.max(0, kids.length - 1) * V_GAP;
  let y = centerY - total / 2;
  for (const c of kids) {
    const cy = y + c.sub / 2;
    c.x = dir === 1 ? parentEdgeX + H_GAP : parentEdgeX - H_GAP - c.w;
    c.y = cy - c.h / 2;
    placeSide(c.children, dir === 1 ? c.x + c.w : c.x, cy, dir);
    y += c.sub + V_GAP;
  }
}

function placeRadial(root: T) {
  const leaves = (t: T): number => (t.children.length ? t.children.reduce((s, c) => s + leaves(c), 0) : 1);
  const maxW = (t: T): number => Math.max(t.w, ...t.children.map(maxW));
  const ring = Math.max(220, maxW(root) + 80);
  const rec = (t: T, a0: number, a1: number, depth: number) => {
    const total = leaves(t);
    let a = a0;
    for (const c of t.children) {
      const share = ((a1 - a0) * leaves(c)) / total;
      const mid = a + share / 2;
      const r = ring * depth + (depth === 1 ? root.w / 4 : 0);
      c.x = root.x + root.w / 2 + Math.cos(mid) * r - c.w / 2;
      c.y = root.y + root.h / 2 + Math.sin(mid) * r - c.h / 2;
      rec(c, a, a + share, depth + 1);
      a += share;
    }
  };
  rec(root, -Math.PI / 2, (3 * Math.PI) / 2, 1);
}

export function layoutMindmap(spec: MindmapSpec, ctx: Ctx): El[] {
  const root = build(spec.root, ctx, 0, "r", "gray");
  root.children.forEach(measureSub);
  const layout = spec.layout ?? "both";
  root.x = 0;
  root.y = 0;
  if (layout === "radial") placeRadial(root);
  else if (layout === "right") {
    measureSub(root);
    placeSide(root.children, root.w, root.h / 2, 1);
  } else {
    // Balance subtrees left/right by height.
    const right: T[] = [];
    const left: T[] = [];
    let hr = 0,
      hl = 0;
    for (const c of root.children) {
      if (hr <= hl) {
        right.push(c);
        hr += c.sub + V_GAP;
      } else {
        left.push(c);
        hl += c.sub + V_GAP;
      }
    }
    placeSide(right, root.w, root.h / 2, 1);
    placeSide(left, 0, root.h / 2, -1);
  }

  const nodes: El[] = [];
  const links: El[] = [];
  const els = new Map<string, El>();
  const visit = (t: T, parent: T | null) => {
    const c = PALETTE[t.color];
    const id = `${ctx.idPrefix}.n.${t.path}`;
    const s = shape(t.depth === 0 ? "ellipse" : "rectangle", id, t.x, t.y, t.w, t.h, {
      backgroundColor: t.depth === 0 ? PALETTE.gray[1] : t.depth === 1 ? c[1] : c[0],
      strokeColor: t.depth === 0 ? INK : c[4],
      strokeWidth: t.depth <= 1 ? 2 : 1,
      roughness: ctx.look.roughness,
      customData: ctx.cd("node", t.path),
    });
    els.set(t.path, s);
    nodes.push(s, boundText(s, t.label, { fontSize: t.depth === 0 ? 28 : t.depth === 1 ? 20 : 16, font: ctx.look.font, strokeColor: INK }));
    if (parent) {
      const p = els.get(parent.path)!;
      const pc: Point = [p.x + p.width / 2, p.y + p.height / 2];
      const cc: Point = [s.x + s.width / 2, s.y + s.height / 2];
      let start: Point, end: Point;
      if (layout === "radial") {
        start = edgePoint(p, cc);
        end = edgePoint(s, pc);
      } else {
        const toRight = cc[0] > pc[0];
        start = parent.depth === 0 ? edgePoint(p, cc) : [toRight ? p.x + p.width : p.x, pc[1]];
        end = [toRight ? s.x : s.x + s.width, cc[1]];
      }
      const mid: Point = layout === "radial" ? [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2] : [start[0] + (end[0] - start[0]) * 0.5, end[1]];
      links.push(
        arrow(`${ctx.idPrefix}.l.${t.path}`, [start, mid, end], {
          start: p,
          end: s,
          endArrowhead: null,
          curved: layout !== "radial",
          strokeColor: c[3],
          strokeWidth: t.depth === 1 ? 3 : 2,
          roughness: ctx.look.roughness,
          customData: ctx.cd("link", t.path),
        }),
      );
    }
    for (const k of t.children) visit(k, t);
  };
  visit(root, null);
  return [...links, ...nodes];
}

/** Point on the bounding ellipse/box of `e` towards `target`. */
function edgePoint(e: El, target: Point): Point {
  const cx = e.x + e.width / 2;
  const cy = e.y + e.height / 2;
  const dx = target[0] - cx;
  const dy = target[1] - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  if (e.type === "ellipse") {
    const a = e.width / 2,
      b = e.height / 2;
    const t = 1 / Math.sqrt((dx * dx) / (a * a) + (dy * dy) / (b * b));
    return [cx + dx * t, cy + dy * t];
  }
  const t = Math.min(e.width / 2 / Math.abs(dx || 1e-9), e.height / 2 / Math.abs(dy || 1e-9));
  return [cx + dx * t, cy + dy * t];
}
