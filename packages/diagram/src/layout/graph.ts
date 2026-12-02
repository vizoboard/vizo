/**
 * Generic layered-graph renderer: node/edge/group model → ELK layout → Excalidraw elements.
 * Used by flowchart, component, class and state diagrams.
 */
import ELK from "elkjs/lib/elk.bundled.js";
import {
  arrow,
  arrowLabel,
  PALETTE,
  shape,
  text,
  type Arrowhead,
  type El,
  type Look,
  type Point,
} from "../elements";
import { measureText } from "../text";
import type { ColorName, GroupSpec } from "../schema";

export interface GNode {
  id: string;
  width: number;
  height: number;
  /** Build the node's elements at (x, y). The element whose id === bindId receives arrow bindings. */
  render: (x: number, y: number) => El[];
  bindId: string;
  /**
   * Where the bindId element sits within the node's box, when the box holds more than it (e.g. a picture
   * beside the shape). Arrow ends are moved from the box's border onto this one.
   */
  anchor?: { x: number; y: number; width: number; height: number };
}

export interface GEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  startArrowhead?: Arrowhead;
  endArrowhead?: Arrowhead;
  /** Lay out as to→from (e.g. inheritance, so parents sit above children). */
  reverseForLayout?: boolean;
  fromLabel?: string;
  toLabel?: string;
}

export interface GraphModel {
  direction: "TB" | "LR" | "BT" | "RL";
  nodes: GNode[];
  edges: GEdge[];
  groups: GroupSpec[];
  look: Look;
  idPrefix: string;
  customData: (role: string, ref: string) => Record<string, any>;
  /** Use Excalidraw elbow arrows (orthogonal, re-route on drag). */
  elbowed?: boolean;
  spacing?: number;
}

const DIR = { TB: "DOWN", BT: "UP", LR: "RIGHT", RL: "LEFT" } as const;

let elk: InstanceType<typeof ELK> | null = null;
const getElk = () => (elk ??= new ELK());

interface ElkShape {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  children?: ElkShape[];
  edges?: ElkEdge[];
  labels?: { text: string; width: number; height: number; x?: number; y?: number }[];
  layoutOptions?: Record<string, string>;
}
interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  labels?: ElkShape["labels"];
  sections?: { startPoint: { x: number; y: number }; endPoint: { x: number; y: number }; bendPoints?: { x: number; y: number }[] }[];
}

const GROUP_LABEL_SIZE = 18;

export async function layoutGraph(m: GraphModel): Promise<El[]> {
  const spacing = m.spacing ?? 60;
  const groupById = new Map(m.groups.map((g) => [g.id, g]));
  const parentOf = new Map<string, string>();
  for (const g of m.groups) for (const c of g.children) parentOf.set(c, g.id);

  const spacingOpts = {
    "elk.layered.spacing.nodeNodeBetweenLayers": String(spacing + 20),
    "elk.spacing.nodeNode": String(spacing),
    "elk.spacing.edgeNode": "28",
    "elk.spacing.edgeEdge": "18",
    "elk.layered.spacing.edgeNodeBetweenLayers": "28",
    "elk.layered.spacing.edgeEdgeBetweenLayers": "18",
    "elk.spacing.edgeLabel": "6",
  };
  const shapes = new Map<string, ElkShape>();
  for (const n of m.nodes) shapes.set(n.id, { id: n.id, width: n.width, height: n.height });
  for (const g of m.groups) {
    const lbl = g.label ? measureText(g.label, GROUP_LABEL_SIZE, m.look.font) : { width: 0, height: 0 };
    shapes.set(g.id, {
      id: g.id,
      children: [],
      layoutOptions: {
        ...spacingOpts,
        "elk.padding": `[top=${g.label ? Math.ceil(lbl.height) + 28 : 24},left=24,bottom=24,right=24]`,
        "elk.nodeSize.constraints": "MINIMUM_SIZE",
        "elk.nodeSize.minimum": `(${Math.ceil(lbl.width) + 48},60)`,
      },
    });
  }
  const root: ElkShape = {
    id: "__root",
    children: [],
    edges: [],
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": DIR[m.direction],
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      ...spacingOpts,
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
    },
  };
  for (const [id, s] of shapes) {
    const p = parentOf.get(id);
    (p ? shapes.get(p)! : root).children!.push(s);
  }
  for (const e of m.edges) {
    const [s, t] = e.reverseForLayout ? [e.to, e.from] : [e.from, e.to];
    const labels = e.label ? [{ text: e.label, ...measureText(e.label, 16, m.look.font) }] : undefined;
    if (labels) {
      labels[0].width += 12;
      labels[0].height += 6;
    }
    root.edges!.push({ id: e.id, sources: [s], targets: [t], labels });
  }

  const out = (await getElk().layout(root as any)) as ElkShape;

  // Collect absolute positions (shapeCoords ROOT → already absolute).
  const pos = new Map<string, { x: number; y: number; w: number; h: number }>();
  const walk = (s: ElkShape) => {
    for (const c of s.children ?? []) {
      pos.set(c.id, { x: c.x ?? 0, y: c.y ?? 0, w: c.width ?? 0, h: c.height ?? 0 });
      walk(c);
    }
  };
  walk(out);

  const groupEls: El[] = [];
  const nodeEls: El[] = [];
  const edgeEls: El[] = [];
  const bindTargets = new Map<string, El>();

  // Groups, outermost first so they paint underneath.
  const depth = (id: string) => {
    let d = 0;
    for (let p = parentOf.get(id); p; p = parentOf.get(p)) d++;
    return d;
  };
  for (const g of [...m.groups].sort((a, b) => depth(a.id) - depth(b.id))) {
    const p = pos.get(g.id)!;
    const c = PALETTE[g.color ?? "gray"];
    const gid = `${m.idPrefix}.g.${g.id}`;
    const rect = shape("rectangle", gid, p.x, p.y, p.w, p.h, {
      strokeColor: c[4],
      backgroundColor: c[0],
      strokeStyle: "dashed",
      strokeWidth: 1,
      roughness: m.look.roughness,
      customData: m.customData("group", g.id),
    });
    groupEls.push(rect);
    if (g.label)
      groupEls.push(
        text(`${gid}.label`, p.x + 14, p.y + 10, g.label, {
          fontSize: GROUP_LABEL_SIZE,
          font: m.look.font,
          strokeColor: c[4],
          customData: m.customData("group-label", g.id),
        }),
      );
  }

  const nodeById = new Map(m.nodes.map((n) => [n.id, n]));
  for (const n of m.nodes) {
    const p = pos.get(n.id)!;
    const els = n.render(p.x, p.y);
    const target = els.find((e) => e.id === n.bindId);
    if (target) bindTargets.set(n.id, target);
    nodeEls.push(...els);
  }

  const outEdges = new Map((out.edges ?? []).map((e) => [e.id, e]));
  // ELK may nest edges into compound children; collect recursively.
  const collectEdges = (s: ElkShape) => {
    for (const e of s.edges ?? []) outEdges.set(e.id, e);
    for (const c of s.children ?? []) collectEdges(c);
  };
  collectEdges(out);

  for (const e of m.edges) {
    const le = outEdges.get(e.id);
    const sec = le?.sections?.[0];
    const from = bindTargets.get(e.from);
    const to = bindTargets.get(e.to);
    let pts: Point[];
    if (sec) {
      pts = [sec.startPoint, ...(sec.bendPoints ?? []), sec.endPoint].map((p) => [p.x, p.y] as Point);
      if (e.reverseForLayout) pts.reverse();
    } else if (from && to) {
      pts = [
        [from.x + from.width / 2, from.y + from.height],
        [to.x + to.width / 2, to.y],
      ];
    } else continue;
    const nFrom = nodeById.get(e.from);
    const nTo = nodeById.get(e.to);
    if (nFrom?.anchor) pts = snapEnd(pts, pos.get(e.from)!, nFrom.anchor, "start");
    if (nTo?.anchor) pts = snapEnd(pts, pos.get(e.to)!, nTo.anchor, "end");
    const isSelf = e.from === e.to;
    const a = arrow(`${m.idPrefix}.e.${e.id}`, pts, {
      start: from,
      end: to,
      startArrowhead: e.startArrowhead ?? null,
      endArrowhead: e.endArrowhead === undefined ? "arrow" : e.endArrowhead,
      strokeStyle: e.dashed ? "dashed" : "solid",
      roughness: m.look.roughness,
      elbowed: m.elbowed && !isSelf && pts.length > 2,
      customData: m.customData("edge", e.id),
    });
    edgeEls.push(a);
    if (e.label) edgeEls.push(arrowLabel(a, e.label, { font: m.look.font }));
    // Multiplicity labels near endpoints (UML).
    const endLabel = (lbl: string | undefined, p: Point, q: Point, role: string) => {
      if (!lbl) return;
      const dx = Math.sign(q[0] - p[0]);
      const dy = Math.sign(q[1] - p[1]);
      const m2 = measureText(lbl, 14, m.look.font);
      const x = p[0] + (dx !== 0 ? dx * 8 + (dx < 0 ? -m2.width : 0) : 8);
      const y = p[1] + (dy !== 0 ? dy * 6 + (dy < 0 ? -m2.height : 0) : -m2.height - 4);
      edgeEls.push(
        text(`${a.id}.${role}`, x, y, lbl, { fontSize: 14, font: m.look.font, customData: m.customData(role, e.id) }),
      );
    };
    endLabel(e.fromLabel, pts[0], pts[1], "from-mult");
    endLabel(e.toLabel, pts[pts.length - 1], pts[pts.length - 2], "to-mult");
  }

  return [...groupEls, ...nodeEls, ...edgeEls];
}

type Box = { x: number; y: number; w: number; h: number };

/**
 * Move an orthogonal route's end from the border of a node's box onto the border of its anchor (the
 * shape inside the box), keeping the route orthogonal. An end that's off the shape keeps its relative
 * place along the side, so several arrows on one side stay apart and in order.
 */
export function snapEnd(pts: Point[], box: Box, anchor: NonNullable<GNode["anchor"]>, which: "start" | "end"): Point[] {
  const out = pts.map((p) => [p[0], p[1]] as Point);
  if (which === "end") out.reverse();
  const [px, py] = out[0];
  const a = { x: box.x + anchor.x, y: box.y + anchor.y, w: anchor.width, h: anchor.height };
  // Which side of the box the end is on: the nearest one.
  const d = { top: Math.abs(py - box.y), bottom: Math.abs(py - (box.y + box.h)), left: Math.abs(px - box.x), right: Math.abs(px - (box.x + box.w)) };
  const side = (Object.keys(d) as (keyof typeof d)[]).reduce((s, k) => (d[k] < d[s] ? k : s), "top");
  const vertical = side === "top" || side === "bottom"; // the end's segment runs vertically
  // Keep the end where it is when that's on the shape already (so straight runs stay straight);
  // otherwise move it to the same relative place along the shape's side.
  const along = (v: number, boxStart: number, boxLen: number, start: number, len: number) => {
    if (v >= start + len * 0.15 && v <= start + len * 0.85) return v;
    const t = (v - boxStart) / (boxLen || 1);
    return start + len * Math.min(0.85, Math.max(0.15, t));
  };
  const p: Point = vertical
    ? [along(px, box.x, box.w, a.x, a.w), side === "top" ? a.y : a.y + a.h]
    : [side === "left" ? a.x : a.x + a.w, along(py, box.y, box.h, a.y, a.h)];
  const moved = vertical ? Math.abs(p[0] - px) >= 0.5 : Math.abs(p[1] - py) >= 0.5;
  out[0] = p;
  if (moved) {
    if (out.length > 2) {
      // The next point turns the corner: slide it with the end, keeping both segments straight.
      if (vertical) out[1] = [p[0], out[1][1]];
      else out[1] = [out[1][0], p[1]];
    } else {
      // A straight run: add a jog halfway.
      const q = out[1];
      out.splice(1, 0, ...((vertical
        ? [[p[0], (p[1] + q[1]) / 2], [q[0], (p[1] + q[1]) / 2]]
        : [[(p[0] + q[0]) / 2, p[1]], [(p[0] + q[0]) / 2, q[1]]]) as Point[]));
    }
  }
  if (which === "end") out.reverse();
  return out;
}

export function colorOf(name: ColorName | undefined, fallback: ColorName) {
  return PALETTE[name ?? fallback];
}
