import { describe, expect, it } from "vitest";
import { elementBounds, parseSpec, renderDiagram, SpecError, summarizeScene, type El } from "../src";
import { samples } from "../src/samples";

const overlap = (a: El, b: El) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe.each(Object.entries(samples))("%s", (name, raw) => {
  it("renders valid, non-overlapping, consistently bound elements", async () => {
    const spec = parseSpec(raw);
    const { elements, frameId } = await renderDiagram(spec, { diagramId: `d_${name}`, origin: { x: 100, y: 50 } });
    const byId = new Map(elements.map((e) => [e.id, e]));
    expect(byId.size).toBe(elements.length); // unique ids

    for (const e of elements) {
      expect(Number.isFinite(e.x) && Number.isFinite(e.y)).toBe(true);
      if (e.id !== frameId) expect(e.frameId).toBe(frameId);
      // back-references
      for (const be of e.boundElements ?? []) expect(byId.has(be.id), `${e.id} → ${be.id}`).toBe(true);
      if (e.containerId) expect(byId.get(e.containerId)?.boundElements?.some((b: any) => b.id === e.id)).toBe(true);
      for (const k of ["startBinding", "endBinding"] as const) {
        const b = e[k];
        if (!b) continue;
        const t = byId.get(b.elementId)!;
        expect(t, `${e.id}.${k}`).toBeTruthy();
        expect(t.boundElements?.some((x: any) => x.id === e.id)).toBe(true);
        // endpoint should be on/near target's bounding box
        const p = k === "startBinding" ? e.points[0] : e.points[e.points.length - 1];
        const px = e.x + p[0], py = e.y + p[1];
        const slack = 12;
        expect(px >= t.x - slack && px <= t.x + t.width + slack && py >= t.y - slack && py <= t.y + t.height + slack, `${e.id} ${k} (${px},${py}) vs ${t.id} [${t.x},${t.y},${t.width},${t.height}]`).toBe(true);
      }
    }
    const nodes = elements.filter((e) => ["node", "participant"].includes(e.customData?.vizo?.role) && e.type !== "text");
    for (let i = 0; i < nodes.length; i++)
      for (let j = i + 1; j < nodes.length; j++) expect(overlap(nodes[i], nodes[j]), `${nodes[i].id} overlaps ${nodes[j].id}`).toBe(false);

    const frame = byId.get(frameId)!;
    for (const e of elements) {
      if (e === frame) continue;
      const b = elementBounds([e])!;
      expect(b.minX >= frame.x && b.minY >= frame.y && b.maxX <= frame.x + frame.width + 1 && b.maxY <= frame.y + frame.height + 1, `${e.id} inside frame`).toBe(true);
    }
  });
});

describe("validation", () => {
  it("reports dangling edges", () => {
    expect(() => parseSpec({ kind: "flowchart", nodes: [{ id: "a", label: "A" }], edges: [{ from: "a", to: "b" }] })).toThrow(SpecError);
  });
  it("reports schema errors with paths", () => {
    try {
      parseSpec({ kind: "flowchart", nodes: [] });
    } catch (e) {
      expect((e as Error).message).toContain("nodes");
    }
  });
});

describe("summary", () => {
  it("hides generated elements and lists human additions", async () => {
    const { elements, frameId } = await renderDiagram(parseSpec(samples.flowchart), { diagramId: "d1" });
    const human: El = { ...elements[0], id: "h1", type: "rectangle", customData: undefined, frameId, boundElements: [] };
    const s = summarizeScene([...elements, human], [{ id: "d1", kind: "flowchart", title: null, frameElementId: frameId }]);
    expect(s.diagrams[0].title).toBe("Login flow");
    expect(s.diagrams[0].humanAdditions.map((i) => i.id)).toEqual(["h1"]);
    expect(s.items).toEqual([]);
  });
});
