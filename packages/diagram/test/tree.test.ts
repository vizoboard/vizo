import { describe, expect, it } from "vitest";
import { boundText, buildTree, frame, hitPoint, moveNode, shape, walkTree, type El, type TreeNode } from "../src";

/** z-order (bottom → top): A, B(+label, in group g1), C(in g1), [frame F: D], F */
function scene(): El[] {
  const a = shape("rectangle", "A", 0, 0, 100, 50);
  const b = shape("rectangle", "B", 200, 0, 100, 50, { groupIds: ["g1"] });
  const bt = boundText(b, "Hello");
  const c = shape("ellipse", "C", 400, 0, 100, 50, { groupIds: ["g1"] });
  const f = frame("F", 0, 300, 400, 300, "My frame");
  const d = { ...shape("diamond", "D", 50, 350, 100, 100), frameId: "F" };
  return [a, b, bt, c, d, f];
}
const find = (nodes: TreeNode[], key: string) => {
  let hit: TreeNode | undefined;
  walkTree(nodes, (n) => n.key === key && (hit = n));
  return hit!;
};
const ids = (els: El[] | null) => els!.map((e) => e.id).join(",");

describe("buildTree", () => {
  it("nests frames and groups, topmost first, labels from text", () => {
    const t = buildTree(scene());
    expect(t.map((n) => n.key)).toEqual(["f:F", "g:g1", "e:A"]);
    const f = t[0] as any;
    expect(f.label).toBe("My frame");
    expect(f.children.map((n: TreeNode) => n.key)).toEqual(["e:D"]);
    const g = t[1] as any;
    expect(g.children.map((n: TreeNode) => n.label)).toEqual(["Ellipse", "Hello"]);
    expect(g.elementIds.sort()).toEqual(["B", "B.t", "C"]);
  });

  it("names a bound arrow after its endpoints and skips deleted elements", () => {
    const els = scene();
    els.push({ ...shape("rectangle", "X", 0, 0, 1, 1), isDeleted: true });
    els.push({ ...shape("rectangle", "AR", 0, 0, 1, 1), type: "arrow", points: [[0, 0], [1, 0]], startBinding: { elementId: "A" }, endBinding: { elementId: "B" } });
    const t = buildTree(els);
    expect(t[0].label).toBe("Rectangle → Hello");
    expect(t.some((n) => n.key === "e:X")).toBe(false);
  });
});

describe("moveNode", () => {
  it("reorders within the canvas (before = higher z)", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "e:A"), find(t, "g:g1"), "before");
    expect(ids(next)).toBe("B,B.t,C,A,D,F");
    expect(next!.find((e) => e.id === "A")!.index).toBeNull();
  });

  it("moves an element out of a group and the label follows", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "e:B"), find(t, "e:A"), "after")!;
    expect(ids(next)).toBe("B,B.t,A,C,D,F");
    expect(next.find((e) => e.id === "B")!.groupIds).toEqual([]);
    expect(next.find((e) => e.id === "B.t")!.groupIds).toEqual([]);
  });

  it("moves an element into a group", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "e:A"), find(t, "g:g1"), "inside")!;
    expect(next.find((e) => e.id === "A")!.groupIds).toEqual(["g1"]);
    expect(ids(next)).toBe("B,B.t,C,A,D,F");
  });

  it("moves a group into a frame, translating it inside and keeping it above the frame's children", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "g:g1"), find(t, "f:F"), "inside")!;
    expect(ids(next)).toBe("A,D,B,B.t,C,F");
    const b = next.find((e) => e.id === "B")!;
    expect(b.frameId).toBe("F");
    expect(b.groupIds).toEqual(["g1"]);
    // placed to the right of the frame's existing child D, and the frame grows to fit
    const d = next.find((e) => e.id === "D")!;
    expect(b.x).toBe(d.x + d.width + 40);
    expect(b.y).toBe(d.y);
    const f = next.find((e) => e.id === "F")!;
    const c = next.find((e) => e.id === "C")!;
    expect(f.x + f.width).toBeGreaterThanOrEqual(c.x + c.width);
    expect(f.version).toBe(2);
  });

  it("leaves elements already inside the frame where they are", () => {
    const els = scene().map((e) => (e.id === "A" ? { ...e, x: 200, y: 400 } : e));
    const t = buildTree(els);
    const next = moveNode(els, find(t, "e:A"), find(t, "f:F"), "inside")!;
    const a = next.find((e) => e.id === "A")!;
    expect([a.x, a.y, a.frameId]).toEqual([200, 400, "F"]);
    expect(next.find((e) => e.id === "F")!.version).toBe(1);
  });

  it("moves a frame with its children", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "f:F"), find(t, "e:A"), "after")!;
    expect(ids(next)).toBe("D,F,A,B,B.t,C");
    expect(next.find((e) => e.id === "D")!.frameId).toBe("F");
  });

  it("moves an element out of its frame by dropping it beside the frame", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "e:D"), find(t, "f:F"), "before")!;
    expect(ids(next)).toBe("A,B,B.t,C,F,D");
    expect(next.find((e) => e.id === "D")!.frameId).toBeNull();
    expect(buildTree(next).map((n) => n.key)).toEqual(["e:D", "f:F", "g:g1", "e:A"]);
  });

  it("moves an element out of a group by dropping it into the enclosing scope", () => {
    const els = scene();
    const t = buildTree(els);
    const next = moveNode(els, find(t, "e:B"), find(t, "g:g1"), "after")!;
    expect(next.find((e) => e.id === "B")!.groupIds).toEqual([]);
    expect(ids(next)).toBe("A,B,B.t,C,D,F");
  });

  it("rejects invalid drops and no-ops", () => {
    const els = scene();
    const t = buildTree(els);
    expect(moveNode(els, find(t, "g:g1"), find(t, "e:C"), "before")).toBeNull(); // into own descendant
    expect(moveNode(els, find(t, "f:F"), find(t, "g:g1"), "inside")).toBeNull(); // frames don't nest
    expect(moveNode(els, find(t, "e:A"), find(t, "e:C"), "inside")).toBeNull(); // elements aren't containers
    expect(moveNode(els, find(t, "e:C"), find(t, "e:B"), "before")).toBeNull(); // already there
  });
});

describe("hitPoint", () => {
  it("uses the left-edge midpoint, rotated about the centre", () => {
    const r = { id: "r", type: "rectangle", x: 10, y: 20, width: 100, height: 40, version: 1, versionNonce: 1, isDeleted: false };
    expect(hitPoint(r)).toEqual({ x: 10, y: 40 });
    const p = hitPoint({ ...r, angle: Math.PI / 2 });
    expect(p.x).toBeCloseTo(60);
    expect(p.y).toBeCloseTo(-10);
  });
  it("uses the middle of a line's first segment", () => {
    const a = { id: "a", type: "arrow", x: 100, y: 100, width: 50, height: 0, points: [[0, 0], [50, 0], [50, 80]], version: 1, versionNonce: 1, isDeleted: false };
    expect(hitPoint(a)).toEqual({ x: 125, y: 100 });
  });
});
