/**
 * Map each graph-shaped diagram kind onto the generic GraphModel.
 */
import {
  arrow,
  boundText,
  fitContainer,
  image,
  INK,
  PALETTE,
  shape,
  text,
  type Arrowhead,
  type El,
  type Look,
} from "../elements";
import { measureText, wrapText } from "../text";
import type { ClassSpec, ColorName, ComponentSpec, FlowchartSpec, StateSpec } from "../schema";
import type { GEdge, GNode, GraphModel } from "./graph";

type Ctx = {
  idPrefix: string;
  look: Look;
  cd: (role: string, ref: string) => Record<string, any>;
  images: Record<string, { width: number; height: number }>;
};

const NODE_FONT = 20;
const MAX_LABEL_W = 260;

/** A labelled box (rectangle / ellipse / diamond) sized to its text. */
function labelledNode(
  ctx: Ctx,
  nodeId: string,
  label: string,
  kind: "rectangle" | "ellipse" | "diamond",
  colors: { stroke: string; bg: string },
  opts: { fontSize?: number; strokeStyle?: "solid" | "dashed"; minW?: number; minH?: number; maxW?: number } = {},
): GNode {
  const fontSize = opts.fontSize ?? NODE_FONT;
  const maxW = opts.maxW ?? (kind === "diamond" ? 160 : MAX_LABEL_W);
  const wrapped = wrapText(label, fontSize, ctx.look.font, maxW);
  const m = measureText(wrapped, fontSize, ctx.look.font);
  const fit = fitContainer(kind, m.width, m.height);
  const w = Math.max(fit.w, opts.minW ?? 140);
  const h = Math.max(fit.h, opts.minH ?? 64);
  const id = `${ctx.idPrefix}.n.${nodeId}`;
  return {
    id: nodeId,
    width: w,
    height: h,
    bindId: id,
    render: (x, y) => {
      const s = shape(kind, id, x, y, w, h, {
        strokeColor: colors.stroke,
        backgroundColor: colors.bg,
        strokeStyle: opts.strokeStyle,
        roughness: ctx.look.roughness,
        customData: ctx.cd("node", nodeId),
      });
      return [s, boundText(s, wrapped, { fontSize, font: ctx.look.font, strokeColor: INK })];
    },
  };
}

const CARD_PAD = 10;
const CARD_GAP = 8;
/** Excalidraw's BOUND_TEXT_PADDING: bottom-aligned label text sits this far above the container's edge. */
const BOUND_TEXT_PADDING = 5;

/**
 * A node with a picture: a rectangle holding the image at the top and the label (bound text,
 * bottom-aligned) below it. Arrows bind to the rectangle; the three are grouped so they move together.
 */
function imageCard(
  ctx: Ctx,
  nodeId: string,
  label: string,
  fileId: string,
  size: number,
  colors: { stroke: string; bg: string },
  opts: { fontSize?: number; strokeStyle?: "solid" | "dashed"; minW?: number } = {},
): GNode {
  const fontSize = opts.fontSize ?? NODE_FONT;
  const { iw, ih } = imageBox(ctx, fileId, size);
  const wrapped = wrapText(label, fontSize, ctx.look.font, Math.max(MAX_LABEL_W, iw));
  const m = measureText(wrapped, fontSize, ctx.look.font);
  const w = Math.ceil(Math.max(opts.minW ?? 120, iw + CARD_PAD * 2, m.width + 10 + CARD_PAD * 2));
  const h = Math.ceil(CARD_PAD + ih + CARD_GAP + m.height + BOUND_TEXT_PADDING);
  const id = `${ctx.idPrefix}.n.${nodeId}`;
  return {
    id: nodeId,
    width: w,
    height: h,
    bindId: id,
    render: (x, y) => {
      const groupIds = [`${id}.grp`];
      const s = shape("rectangle", id, x, y, w, h, {
        strokeColor: colors.stroke,
        backgroundColor: colors.bg,
        strokeStyle: opts.strokeStyle,
        roughness: ctx.look.roughness,
        groupIds,
        customData: ctx.cd("node", nodeId),
      });
      const pic = image(`${id}.img`, x + (w - iw) / 2, y + CARD_PAD, iw, ih, fileId, { groupIds, customData: ctx.cd("node-image", nodeId) });
      const t = boundText(s, wrapped, { fontSize, font: ctx.look.font, strokeColor: INK, verticalAlign: "bottom" });
      t.y = y + h - BOUND_TEXT_PADDING - t.height;
      return [s, pic, t];
    },
  };
}

const DEFAULT_IMAGE_SIZE = 96;
const BESIDE_GAP = 14;

/** Scale an image's natural size so its longer side is `size`. */
function imageBox(ctx: Ctx, fileId: string, size: number) {
  const natural = ctx.images[fileId];
  const k = size / Math.max(natural.width, natural.height);
  return { iw: Math.round(natural.width * k), ih: Math.round(natural.height * k) };
}

/**
 * A node with a picture next to it: the node keeps its own shape and label, and the picture sits across
 * the flow from it (right in TB/BT, below in LR/RL) so arrows never have to pass it. The layout reserves
 * room for both; `anchor` tells it where the shape is, so arrows attach to the shape, not the picture.
 */
function besideImage(ctx: Ctx, node: GNode, nodeId: string, fileId: string, size: number, direction: string): GNode {
  const { iw, ih } = imageBox(ctx, fileId, size);
  const across = direction === "LR" || direction === "RL" ? "below" : "right";
  const { width: w, height: h } = node;
  const W = across === "right" ? w + BESIDE_GAP + iw : Math.max(w, iw);
  const H = across === "right" ? Math.max(h, ih) : h + BESIDE_GAP + ih;
  const anchor = across === "right" ? { x: 0, y: (H - h) / 2, width: w, height: h } : { x: (W - w) / 2, y: 0, width: w, height: h };
  const id = `${ctx.idPrefix}.n.${nodeId}`;
  return {
    id: nodeId,
    width: W,
    height: H,
    bindId: node.bindId,
    anchor,
    render: (x, y) => {
      const groupIds = [`${id}.grp`];
      const els = node.render(x + anchor.x, y + anchor.y);
      for (const e of els) e.groupIds = [...(e.groupIds ?? []), ...groupIds];
      const [px, py] = across === "right" ? [x + w + BESIDE_GAP, y + (H - ih) / 2] : [x + (W - iw) / 2, y + h + BESIDE_GAP];
      return [...els, image(`${id}.img`, px, py, iw, ih, fileId, { groupIds, customData: ctx.cd("node-image", nodeId) })];
    },
  };
}

const fill = (c: ColorName) => ({ stroke: INK, bg: PALETTE[c][1] });

// ---------------- flowchart ----------------
export function flowchartModel(spec: FlowchartSpec, ctx: Ctx): Omit<GraphModel, "look" | "idPrefix" | "customData"> {
  const nodes = spec.nodes.map((n) => {
    const shp = n.shape ?? "process";
    const def: Record<string, [kind: "rectangle" | "ellipse" | "diamond", color: ColorName]> = {
      process: ["rectangle", "blue"],
      decision: ["diamond", "yellow"],
      terminal: ["ellipse", "green"],
      io: ["rectangle", "violet"],
      database: ["ellipse", "cyan"],
      subroutine: ["rectangle", "indigo"],
      note: ["rectangle", "yellow"],
    };
    const [kind, color] = def[shp];
    if (n.image && n.imagePlacement !== "beside")
      return imageCard(ctx, n.id, n.label, n.image, n.imageSize ?? DEFAULT_IMAGE_SIZE, fill(n.color ?? color), {
        strokeStyle: shp === "note" ? "dashed" : "solid",
        fontSize: shp === "note" ? 16 : NODE_FONT,
      });
    const node = labelledNode(ctx, n.id, n.label, kind, fill(n.color ?? color), {
      strokeStyle: shp === "note" ? "dashed" : "solid",
      fontSize: shp === "note" ? 16 : NODE_FONT,
    });
    return n.image ? besideImage(ctx, node, n.id, n.image, n.imageSize ?? DEFAULT_IMAGE_SIZE, spec.direction ?? "TB") : node;
  });
  const edges: GEdge[] = spec.edges.map((e, i) => ({
    id: `${i}`,
    from: e.from,
    to: e.to,
    label: e.label,
    dashed: e.dashed,
    startArrowhead: e.bidirectional ? "arrow" : null,
  }));
  return { direction: spec.direction ?? "TB", nodes, edges, groups: spec.groups ?? [], elbowed: true };
}

// ---------------- component ----------------
const COMPONENT_STYLE: Record<string, { kind: "rectangle" | "ellipse"; color: ColorName; dashed?: boolean; caption?: string }> = {
  service: { kind: "rectangle", color: "blue" },
  database: { kind: "rectangle", color: "cyan", caption: "database" },
  queue: { kind: "rectangle", color: "orange", caption: "queue" },
  cache: { kind: "rectangle", color: "red", caption: "cache" },
  client: { kind: "rectangle", color: "violet", caption: "client" },
  external: { kind: "rectangle", color: "gray", dashed: true, caption: "external" },
  storage: { kind: "rectangle", color: "teal", caption: "storage" },
  function: { kind: "rectangle", color: "lime", caption: "function" },
  user: { kind: "ellipse", color: "pink" },
  generic: { kind: "rectangle", color: "gray" },
};

export function componentModel(spec: ComponentSpec, ctx: Ctx): Omit<GraphModel, "look" | "idPrefix" | "customData"> {
  const nodes = spec.nodes.map((n) => {
    const st = COMPONENT_STYLE[n.type ?? "service"];
    const lines = [n.label];
    if (n.tech) lines.push(`[${n.tech}]`);
    else if (st.caption) lines.push(`«${st.caption}»`);
    if (n.description) lines.push(wrapText(n.description, 16, ctx.look.font, MAX_LABEL_W));
    if (n.image && n.imagePlacement !== "beside")
      return imageCard(ctx, n.id, lines.join("\n"), n.image, n.imageSize ?? DEFAULT_IMAGE_SIZE, fill(n.color ?? st.color), {
        strokeStyle: st.dashed ? "dashed" : "solid",
        fontSize: n.description ? 16 : 18,
        minW: 160,
      });
    const node = labelledNode(ctx, n.id, lines.join("\n"), st.kind, fill(n.color ?? st.color), {
      strokeStyle: st.dashed ? "dashed" : "solid",
      fontSize: n.description ? 16 : 18,
      minW: 160,
      minH: 72,
    });
    return n.image ? besideImage(ctx, node, n.id, n.image, n.imageSize ?? DEFAULT_IMAGE_SIZE, spec.direction ?? "LR") : node;
  });
  const edges: GEdge[] = spec.edges.map((e, i) => ({
    id: `${i}`,
    from: e.from,
    to: e.to,
    label: e.label,
    dashed: e.dashed,
    startArrowhead: e.bidirectional ? "arrow" : null,
  }));
  return {
    direction: spec.direction ?? "LR",
    nodes,
    edges,
    groups: spec.groups ?? [],
    elbowed: true,
    spacing: 70,
  };
}

// ---------------- UML class ----------------
export function classModel(spec: ClassSpec, ctx: Ctx): Omit<GraphModel, "look" | "idPrefix" | "customData"> {
  const font = ctx.look.font;
  const nodes: GNode[] = spec.classes.map((c) => {
    const header = (c.stereotype ? `«${c.stereotype}»\n` : "") + c.name;
    const attrs = (c.attributes ?? []).join("\n");
    const meths = (c.methods ?? []).join("\n");
    const hM = measureText(header, 20, font);
    const aM = attrs ? measureText(attrs, 16, font) : { width: 0, height: 20 };
    const mM = meths ? measureText(meths, 16, font) : { width: 0, height: 20 };
    const padX = 14;
    const w = Math.max(180, hM.width + padX * 2 + 10, aM.width + padX * 2, mM.width + padX * 2);
    const hH = hM.height + 20;
    const aH = aM.height + 16;
    const mH = mM.height + 16;
    const h = hH + aH + mH;
    const id = `${ctx.idPrefix}.n.${c.id}`;
    const color = PALETTE[c.color ?? (c.stereotype === "interface" ? "green" : "blue")];
    return {
      id: c.id,
      width: w,
      height: h,
      bindId: id,
      render: (x, y) => {
        const group = [`${id}.grp`];
        const box = shape("rectangle", id, x, y, w, h, {
          backgroundColor: color[0],
          roughness: ctx.look.roughness,
          rounded: false,
          groupIds: group,
          customData: ctx.cd("node", c.id),
        });
        const head = shape("rectangle", `${id}.head`, x, y, w, hH, {
          backgroundColor: color[1],
          roughness: ctx.look.roughness,
          rounded: false,
          groupIds: group,
          customData: ctx.cd("class-header", c.id),
        });
        const els: El[] = [box, head];
        const name = text(`${id}.name`, x + (w - hM.width) / 2, y + 10, header, {
          fontSize: 20,
          font,
          textAlign: "center",
          groupIds: group,
          customData: ctx.cd("class-name", c.id),
        });
        els.push(name);
        const div = arrow(`${id}.div`, [
          [x, y + hH + aH],
          [x + w, y + hH + aH],
        ], { kind: "line", roughness: ctx.look.roughness, groupIds: group, strokeWidth: 1 });
        els.push(div);
        if (attrs)
          els.push(
            text(`${id}.attrs`, x + padX, y + hH + 8, attrs, { fontSize: 16, font, groupIds: group, customData: ctx.cd("class-attrs", c.id) }),
          );
        if (meths)
          els.push(
            text(`${id}.meths`, x + padX, y + hH + aH + 8, meths, { fontSize: 16, font, groupIds: group, customData: ctx.cd("class-methods", c.id) }),
          );
        return els;
      },
    };
  });
  const REL: Record<string, { start?: Arrowhead; end?: Arrowhead; dashed?: boolean; reverse?: boolean }> = {
    inheritance: { end: "triangle_outline", reverse: true },
    realization: { end: "triangle_outline", dashed: true, reverse: true },
    association: { end: "arrow" },
    aggregation: { start: "diamond_outline", end: null },
    composition: { start: "diamond", end: null },
    dependency: { end: "arrow", dashed: true },
  };
  const edges: GEdge[] = spec.relations.map((r, i) => {
    const t = REL[r.type ?? "association"];
    return {
      id: `${i}`,
      from: r.from,
      to: r.to,
      label: r.label,
      dashed: t.dashed,
      startArrowhead: t.start ?? null,
      endArrowhead: t.end === undefined ? "arrow" : t.end,
      reverseForLayout: t.reverse,
      fromLabel: r.fromMult,
      toLabel: r.toMult,
    };
  });
  return { direction: spec.direction ?? "TB", nodes, edges, groups: spec.groups ?? [], elbowed: true, spacing: 70 };
}

// ---------------- state machine ----------------
export function stateModel(spec: StateSpec, ctx: Ctx): Omit<GraphModel, "look" | "idPrefix" | "customData"> {
  const nodes: GNode[] = spec.states.map((s) => {
    const type = s.type ?? "state";
    const id = `${ctx.idPrefix}.n.${s.id}`;
    if (type === "initial" || type === "final") {
      const size = type === "initial" ? 28 : 34;
      return {
        id: s.id,
        width: size,
        height: size,
        bindId: id,
        render: (x, y) => {
          const outer = shape("ellipse", id, x, y, size, size, {
            backgroundColor: type === "initial" ? INK : "#ffffff",
            roughness: 0,
            customData: ctx.cd("node", s.id),
            groupIds: [`${id}.grp`],
          });
          if (type === "initial") return [outer];
          const inner = shape("ellipse", `${id}.inner`, x + 7, y + 7, size - 14, size - 14, {
            backgroundColor: INK,
            roughness: 0,
            groupIds: [`${id}.grp`],
            customData: ctx.cd("final-inner", s.id),
          });
          return [outer, inner];
        },
      };
    }
    if (type === "choice") {
      return labelledNode(ctx, s.id, s.label ?? "?", "diamond", fill(s.color ?? "yellow"), { minW: 60, minH: 60, fontSize: 16 });
    }
    return labelledNode(ctx, s.id, s.label ?? s.id, "rectangle", fill(s.color ?? "teal"), { minW: 120, minH: 56 });
  });
  const edges: GEdge[] = spec.transitions.map((t, i) => ({
    id: `${i}`,
    from: t.from,
    to: t.to,
    label: t.label,
    dashed: t.dashed,
  }));
  return { direction: spec.direction ?? "TB", nodes, edges, groups: spec.groups ?? [], elbowed: true };
}
