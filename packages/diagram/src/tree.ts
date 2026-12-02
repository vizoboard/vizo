/**
 * Scene outline for the layers panel: frames → groups → elements, topmost first,
 * plus the move operation behind drag-and-drop. Pure functions over Excalidraw elements.
 */
import { elementBounds, randomNonce, type Bounds, type El } from "./elements";

/** Where a node lives: its frame (null = canvas) and group path, outermost group first. */
export interface TreeParent {
  frameId: string | null;
  groupPath: string[];
}

interface NodeBase {
  /** Stable key: `f:<id>`, `g:<groupId>`, `e:<id>`. */
  key: string;
  label: string;
  parent: TreeParent;
  /** Every element the node stands for, including bound text (and a frame's children). */
  elementIds: string[];
}
export interface FrameNode extends NodeBase {
  kind: "frame";
  elementId: string;
  children: TreeNode[];
}
export interface GroupNode extends NodeBase {
  kind: "group";
  groupId: string;
  children: TreeNode[];
}
export interface ElementNode extends NodeBase {
  kind: "element";
  elementId: string;
  type: string;
}
export type TreeNode = FrameNode | GroupNode | ElementNode;

const TYPE_LABEL: Record<string, string> = {
  rectangle: "Rectangle",
  ellipse: "Ellipse",
  diamond: "Diamond",
  arrow: "Arrow",
  line: "Line",
  freedraw: "Drawing",
  text: "Text",
  image: "Image",
  embeddable: "Embed",
  iframe: "Embed",
  frame: "Frame",
  magicframe: "Frame",
};

const isFrame = (e: El) => e.type === "frame" || e.type === "magicframe";
const oneLine = (s: string, max = 60) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export function buildTree(elements: readonly El[]): TreeNode[] {
  const live = elements.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  const boundText = new Map<string, El>();
  for (const e of live) if (e.type === "text" && e.containerId && byId.has(e.containerId)) boundText.set(e.containerId, e);
  const frameIds = new Set(live.filter(isFrame).map((e) => e.id));
  const scopeOf = (e: El) => (e.frameId && frameIds.has(e.frameId) && !isFrame(e) ? e.frameId : null);

  const nameOf = (e: El): string => {
    if (isFrame(e)) return e.name || "Frame";
    if (e.type === "text") return oneLine(e.text ?? "") || "Text";
    const t = boundText.get(e.id);
    if (t?.text?.trim()) return oneLine(t.text);
    if (e.type === "arrow") {
      const a = e.startBinding && byId.get(e.startBinding.elementId);
      const b = e.endBinding && byId.get(e.endBinding.elementId);
      if (a && b) return `${oneLine(nameOf(a), 24)} → ${oneLine(nameOf(b), 24)}`;
    }
    return TYPE_LABEL[e.type] ?? e.type;
  };
  const idsOf = (e: El) => (boundText.has(e.id) ? [e.id, boundText.get(e.id)!.id] : [e.id]);

  const scopes = new Map<string | null, El[]>();
  for (const e of live) {
    if (e.type === "text" && e.containerId && byId.has(e.containerId)) continue; // shown as its container's label
    const s = scopeOf(e);
    if (!scopes.has(s)) scopes.set(s, []);
    scopes.get(s)!.push(e);
  }

  const buildScope = (frameId: string | null): TreeNode[] => {
    const out: TreeNode[] = [];
    const groups = new Map<string, GroupNode>();
    const members = scopes.get(frameId) ?? [];
    for (let i = members.length - 1; i >= 0; i--) {
      const e = members[i];
      if (isFrame(e)) {
        const children = buildScope(e.id);
        out.push({
          kind: "frame",
          key: `f:${e.id}`,
          elementId: e.id,
          label: nameOf(e),
          parent: { frameId: null, groupPath: [] },
          children,
          elementIds: [e.id, ...children.flatMap((c) => c.elementIds)],
        });
        continue;
      }
      const path = [...(e.groupIds ?? [])].reverse();
      let list = out;
      for (let d = 0; d < path.length; d++) {
        let g = groups.get(path[d]);
        if (!g) {
          g = { kind: "group", key: `g:${path[d]}`, groupId: path[d], label: "Group", parent: { frameId, groupPath: path.slice(0, d) }, children: [], elementIds: [] };
          groups.set(path[d], g);
          list.push(g);
        }
        g.elementIds.push(...idsOf(e));
        list = g.children;
      }
      list.push({ kind: "element", key: `e:${e.id}`, elementId: e.id, type: e.type, label: nameOf(e), parent: { frameId, groupPath: path }, elementIds: idsOf(e) });
    }
    for (const g of groups.values()) g.label = `Group · ${g.children.length}`;
    return out;
  };
  return buildScope(null);
}

/** Visits every node depth-first, passing its ancestors (outermost first). */
export function walkTree(nodes: TreeNode[], fn: (n: TreeNode, ancestors: TreeNode[]) => void, ancestors: TreeNode[] = []) {
  for (const n of nodes) {
    fn(n, ancestors);
    if (n.kind !== "element") walkTree(n.children, fn, [...ancestors, n]);
  }
}

export type DropPosition = "before" | "after" | "inside";

/**
 * Moves `dragged` relative to `target` ("before" = displayed above = higher in z-order).
 * Returns the new element array (moved elements get a bumped version and a null index for
 * Excalidraw to regenerate), or null if the drop is invalid or a no-op.
 */
export function moveNode(elements: readonly El[], dragged: TreeNode, target: TreeNode, position: DropPosition): El[] | null {
  const moved = new Set(dragged.elementIds);
  // Onto itself or one of its own descendants. (A target that merely contains the dragged node is an
  // ancestor: dropping beside or into it is how things move out of frames and groups.)
  if (target.elementIds.every((id) => moved.has(id))) return null;
  if (position === "inside" && target.kind === "element") return null;

  const parent: TreeParent =
    position !== "inside"
      ? target.parent
      : target.kind === "frame"
        ? { frameId: target.elementId, groupPath: [] }
        : { frameId: target.parent.frameId, groupPath: [...target.parent.groupPath, (target as GroupNode).groupId] };
  if (dragged.kind === "frame" && (parent.frameId !== null || parent.groupPath.length)) return null; // frames don't nest

  const rest = elements.filter((e) => !moved.has(e.id));
  const pos = (ids: string[]) => {
    const want = new Set(ids);
    const at: number[] = [];
    rest.forEach((e, i) => want.has(e.id) && at.push(i));
    return at;
  };
  let insertAt: number;
  if (position === "before") insertAt = Math.max(...pos(target.elementIds)) + 1;
  else if (position === "after") insertAt = Math.min(...pos(target.elementIds));
  else {
    // top of the target's own scope; for a frame that's above its children (or just below the frame itself)
    const inner = target.kind === "frame" ? target.elementIds.filter((id) => id !== target.elementId) : target.elementIds;
    const at = pos(inner);
    insertAt = at.length ? Math.max(...at) + 1 : target.kind === "frame" ? pos([target.elementId])[0] : NaN;
  }
  if (!Number.isFinite(insertAt)) return null;

  const keep = dragged.parent.groupPath.length;
  let block = elements
    .filter((e) => moved.has(e.id))
    .map((e) => {
      const next: El = { ...e, index: null, version: e.version + 1, versionNonce: randomNonce(), updated: Date.now() };
      if (dragged.kind !== "frame") {
        const rel = [...(e.groupIds ?? [])].reverse().slice(keep);
        next.groupIds = [...parent.groupPath, ...rel].reverse();
        next.frameId = parent.frameId;
      }
      return next;
    });

  // Moving into a frame from outside it: frames clip their children, so if the elements aren't already
  // inside, place them to the right of the frame's current contents and grow the frame to fit.
  let grownFrame: El | null = null;
  if (dragged.kind !== "frame" && parent.frameId && parent.frameId !== dragged.parent.frameId) {
    const f = elements.find((e) => e.id === parent.frameId);
    const b = elementBounds(block);
    const inside = (x: Bounds, y: { x: number; y: number; width: number; height: number }) =>
      x.minX >= y.x && x.maxX <= y.x + y.width && x.minY >= y.y && x.maxY <= y.y + y.height;
    if (f && b && !inside(b, f)) {
      const PAD = 40;
      const content = elementBounds(rest.filter((e) => e.frameId === f.id));
      const x = content ? content.maxX + PAD : f.x + PAD;
      const y = content ? content.minY : f.y + PAD;
      block = block.map((e) => ({ ...e, x: e.x + x - b.minX, y: e.y + y - b.minY }));
      const w = Math.max(f.width, x + (b.maxX - b.minX) + PAD - f.x);
      const h = Math.max(f.height, y + (b.maxY - b.minY) + PAD - f.y);
      if (w !== f.width || h !== f.height)
        grownFrame = { ...f, width: w, height: h, version: f.version + 1, versionNonce: randomNonce(), updated: Date.now() };
    }
  }

  const before = elements.map((e) => e.id).join();
  const next = [...rest.slice(0, insertAt), ...block, ...rest.slice(insertAt)].map((e) => (grownFrame && e.id === grownFrame.id ? grownFrame : e));
  const unchanged =
    next.map((e) => e.id).join() === before &&
    block.every((e) => {
      const o = elements.find((x) => x.id === e.id)!;
      return o.frameId === e.frameId && (o.groupIds ?? []).join() === (e.groupIds ?? []).join() && o.x === e.x && o.y === e.y;
    });
  return unchanged ? null : next;
}

/**
 * A scene point that hit-tests as `el` in Excalidraw (used to open its context menu from the layers panel).
 * The middle of the left edge lies on the outline of rectangles, ellipses and diamonds, so it hits even
 * unfilled shapes; lines use the middle of their first segment. Rotation is applied about the centre.
 */
export function hitPoint(el: El): { x: number; y: number } {
  const b = elementBounds([{ ...el, isDeleted: false }])!;
  let p: { x: number; y: number };
  const pts = Array.isArray(el.points) ? el.points : null;
  if (pts?.length) {
    const [a, c = a] = pts;
    p = { x: el.x + (a[0] + c[0]) / 2, y: el.y + (a[1] + c[1]) / 2 };
  } else p = { x: el.x, y: el.y + el.height / 2 };
  const angle = el.angle ?? 0;
  if (!angle) return p;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: cx + (p.x - cx) * cos - (p.y - cy) * sin, y: cy + (p.x - cx) * sin + (p.y - cy) * cos };
}
