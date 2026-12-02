/**
 * Scene → compact semantic summary so agents can "read" a board without raw element noise.
 */
import type { El } from "./elements";

export interface DiagramRecord {
  id: string;
  kind: string;
  title: string | null;
  frameElementId: string;
}

export interface BoardSummary {
  diagrams: {
    diagramId: string;
    kind: string;
    title: string | null;
    bounds: { x: number; y: number; width: number; height: number } | null;
    humanAdditions: SummItem[];
  }[];
  items: SummItem[];
  connectors: { id: string; from: string | null; to: string | null; label?: string }[];
  counts: { elements: number; freedraw: number; images: number };
}

interface SummItem {
  id: string;
  type: string;
  text?: string;
  /** Images: the stored file, usable as a diagram node's `image`. */
  fileId?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const r = (n: number) => Math.round(n);

export function summarizeScene(all: El[], diagrams: DiagramRecord[]): BoardSummary {
  const els = all.filter((e) => !e.isDeleted);
  const byId = new Map(els.map((e) => [e.id, e]));
  const textOf = new Map<string, string>();
  for (const e of els) if (e.type === "text" && e.containerId) textOf.set(e.containerId, e.text);

  const diagramFrames = new Map(diagrams.map((d) => [d.frameElementId, d]));
  const extras = new Map<string, SummItem[]>();
  const items: SummItem[] = [];
  const connectors: BoardSummary["connectors"] = [];
  let freedraw = 0,
    images = 0;

  for (const e of els) {
    if (e.type === "text" && e.containerId) continue;
    if (e.type === "freedraw") {
      freedraw++;
      continue;
    }
    if (e.type === "image") images++;
    const inDiagram = e.frameId && diagramFrames.has(e.frameId);
    const generated = !!e.customData?.vizo?.diagramId;
    if (inDiagram && generated) continue;
    if (diagramFrames.has(e.id)) continue;
    if (e.type === "arrow" || e.type === "line") {
      if (e.type === "arrow")
        connectors.push({
          id: e.id,
          from: e.startBinding?.elementId ?? null,
          to: e.endBinding?.elementId ?? null,
          ...(textOf.has(e.id) ? { label: textOf.get(e.id) } : {}),
        });
      continue;
    }
    const item: SummItem = {
      id: e.id,
      type: e.type === "frame" ? `frame:${e.name ?? ""}` : e.type,
      ...(e.type === "text" ? { text: e.text } : textOf.has(e.id) ? { text: textOf.get(e.id) } : {}),
      ...(e.type === "image" && e.fileId ? { fileId: e.fileId } : {}),
      x: r(e.x),
      y: r(e.y),
      w: r(e.width),
      h: r(e.height),
    };
    if (inDiagram) {
      const list = extras.get(e.frameId!) ?? [];
      list.push(item);
      extras.set(e.frameId!, list);
    } else items.push(item);
  }

  return {
    diagrams: diagrams.map((d) => {
      const f = byId.get(d.frameElementId);
      return {
        diagramId: d.id,
        kind: d.kind,
        title: (f?.name as string | undefined) ?? d.title,
        bounds: f ? { x: r(f.x), y: r(f.y), width: r(f.width), height: r(f.height) } : null,
        humanAdditions: extras.get(d.frameElementId) ?? [],
      };
    }),
    items,
    connectors,
    counts: { elements: els.length, freedraw, images },
  };
}

/** Human-readable description of selected elements (for "explain this"). */
export function describeElements(all: El[], ids: string[]): { id: string; type: string; text?: string; diagramId?: string; ref?: string }[] {
  const byId = new Map(all.map((e) => [e.id, e]));
  const textOf = new Map<string, string>();
  for (const e of all) if (e.type === "text" && e.containerId && !e.isDeleted) textOf.set(e.containerId, e.text);
  return ids
    .map((id) => byId.get(id))
    .filter((e): e is El => !!e && !e.isDeleted)
    .map((e) => ({
      id: e.id,
      type: e.type,
      ...(e.type === "text" ? { text: e.text } : textOf.has(e.id) ? { text: textOf.get(e.id) } : {}),
      ...(e.customData?.vizo?.diagramId ? { diagramId: e.customData.vizo.diagramId, ref: e.customData.vizo.ref } : {}),
    }));
}
