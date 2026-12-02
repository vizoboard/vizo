import { describe, expect, it } from "vitest";
import { libraryItems, libraryShapes } from "../src";

describe("library shapes", () => {
  const shapes = libraryShapes();

  it("has unique item and element ids", () => {
    expect(new Set(shapes.map((s) => s.id)).size).toBe(shapes.length);
    const ids = shapes.flatMap((s) => s.elements.map((e) => e.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(shapes.map((s) => [s.id, s] as const))("%s is a single valid group", (_id, s) => {
    expect(s.elements.length).toBeGreaterThan(0);
    const byId = new Map(s.elements.map((e) => [e.id, e]));
    for (const e of s.elements) {
      expect(Number.isFinite(e.x) && Number.isFinite(e.y) && e.width >= 0 && e.height >= 0).toBe(true);
      if (s.elements.length > 1) expect(e.groupIds).toEqual([`lib-${s.id.replace(/^vizo-/, "")}`]);
      if (e.containerId) expect(byId.get(e.containerId)?.boundElements?.some((b: any) => b.id === e.id)).toBe(true);
      for (const b of e.boundElements ?? []) expect(byId.has(b.id)).toBe(true);
      if (e.type === "line" || e.type === "arrow") expect(e.points.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("closes polygons so Excalidraw can fill them", () => {
    const tri = shapes.find((s) => s.id === "vizo-triangle")!.elements[0];
    expect(tri.points[0]).toEqual(tri.points[tri.points.length - 1]);
  });

  it("exports Excalidraw v2 library items", () => {
    const items = libraryItems();
    expect(items[0]).toMatchObject({ id: "vizo-triangle", status: "published", name: "Triangle" });
  });
});
