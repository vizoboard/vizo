import { elementBounds, frame, LOOKS, translate, type Bounds, type El } from "./elements";
import { layoutGraph } from "./layout/graph";
import { classModel, componentModel, flowchartModel, stateModel } from "./layout/kinds";
import { layoutMindmap } from "./layout/mindmap";
import { layoutSequence } from "./layout/sequence";
import { DiagramSpec, specImageIds, validateSpec } from "./schema";

export const FRAME_PAD = 40;

/**
 * Version of renderDiagram's output contract: element ids, geometry, styling and the spec schema.
 * Bump it whenever a change makes the same spec render differently. Clients that lay out locally
 * (the vizo-mcp proxy) send theirs, and the server refuses to accept elements from a different version.
 *
 * v2: image nodes (flowchart/component `image`). v1 renders every image-free spec identically.
 * v3: `imagePlacement: "beside"`. v2 renders every other spec identically (it puts those pictures inside).
 */
export const LAYOUT_VERSION = 3;
/** Oldest proxy layout the server still accepts: it renders the same, except that it drops node images. */
export const MIN_LAYOUT_VERSION = 1;

export interface RenderOptions {
  diagramId: string;
  /** Top-left of the frame in scene coordinates. */
  origin?: { x: number; y: number };
  /** Natural pixel size of each image the spec uses, by fileId (see specImageIds). */
  images?: Record<string, { width: number; height: number }>;
}

export interface RenderResult {
  elements: El[];
  frameId: string;
  bounds: Bounds;
}

export class SpecError extends Error {
  constructor(public issues: string[]) {
    super(`Invalid diagram spec:\n- ${issues.join("\n- ")}`);
  }
}

export function vizoData(diagramId: string, role: string, ref: string) {
  return { vizo: { diagramId, role, ref } };
}

/** Parse + validate an untrusted spec; throws SpecError with actionable messages. */
export function parseSpec(input: unknown): DiagramSpec {
  const r = DiagramSpec.safeParse(input);
  if (!r.success) throw new SpecError(r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  const issues = validateSpec(r.data);
  if (issues.length) throw new SpecError(issues);
  return r.data;
}

export async function renderDiagram(spec: DiagramSpec, opts: RenderOptions): Promise<RenderResult> {
  const look = LOOKS[spec.style ?? "sketch"];
  const idPrefix = opts.diagramId;
  const cd = (role: string, ref: string) => vizoData(opts.diagramId, role, ref);
  const images = opts.images ?? {};
  const missing = specImageIds(spec).filter((id) => !images[id]);
  if (missing.length) throw new SpecError(missing.map((id) => `image '${id}' is not on this board; upload it with add_image and use the fileId it returns`));
  const ctx = { idPrefix, look, cd, images };

  let els: El[];
  switch (spec.kind) {
    case "flowchart":
      els = await layoutGraph({ ...flowchartModel(spec, ctx), look, idPrefix, customData: cd });
      break;
    case "component":
      els = await layoutGraph({ ...componentModel(spec, ctx), look, idPrefix, customData: cd });
      break;
    case "class":
      els = await layoutGraph({ ...classModel(spec, ctx), look, idPrefix, customData: cd });
      break;
    case "state":
      els = await layoutGraph({ ...stateModel(spec, ctx), look, idPrefix, customData: cd });
      break;
    case "sequence":
      els = layoutSequence(spec, ctx);
      break;
    case "mindmap":
      els = layoutMindmap(spec, ctx);
      break;
  }

  const b = elementBounds(els)!;
  const origin = opts.origin ?? { x: 0, y: 0 };
  translate(els, origin.x + FRAME_PAD - b.minX, origin.y + FRAME_PAD - b.minY);
  const w = b.maxX - b.minX + FRAME_PAD * 2;
  const h = b.maxY - b.minY + FRAME_PAD * 2;
  const frameId = `${opts.diagramId}.frame`;
  const f = frame(frameId, origin.x, origin.y, w, h, spec.title ?? defaultTitle(spec), {
    customData: cd("frame", opts.diagramId),
  });
  for (const e of els) e.frameId = frameId;
  els.push(f); // frames go after their children in z-order
  return { elements: els, frameId, bounds: { minX: origin.x, minY: origin.y, maxX: origin.x + w, maxY: origin.y + h } };
}

/** Move a rendered diagram (mutating its elements) so its frame's top-left sits at `origin`. */
export function moveRender(r: RenderResult, origin: { x: number; y: number }): RenderResult {
  const dx = origin.x - r.bounds.minX;
  const dy = origin.y - r.bounds.minY;
  translate(r.elements, dx, dy);
  const b = r.bounds;
  return { ...r, bounds: { minX: b.minX + dx, minY: b.minY + dy, maxX: b.maxX + dx, maxY: b.maxY + dy } };
}

function defaultTitle(spec: DiagramSpec): string {
  return { flowchart: "Flowchart", component: "Architecture", class: "Class diagram", sequence: "Sequence diagram", state: "State machine", mindmap: spec.kind === "mindmap" ? spec.root.label : "Mind map" }[spec.kind];
}
