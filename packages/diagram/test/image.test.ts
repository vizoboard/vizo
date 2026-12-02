import { describe, expect, it } from "vitest";
import { bytesToDataURL, dataURLImageInfo, dataURLToBytes, imageInfo, parseSpec, renderDiagram, SpecError, summarizeScene } from "../src";

/** Just enough of each format's header for imageInfo. */
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >> 8) & 255];
const le32 = (n: number) => [...le16(n & 0xffff), ...le16(n >>> 16)];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
export const fakePng = (w: number, h: number) => new Uint8Array([0x89, ...ascii("PNG\r\n\x1a\n"), 0, 0, 0, 13, ...ascii("IHDR"), ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);

describe("imageInfo", () => {
  it("reads PNG, GIF, BMP, WebP and JPEG sizes", () => {
    expect(imageInfo(fakePng(640, 480))).toEqual({ mimeType: "image/png", width: 640, height: 480 });
    expect(imageInfo(new Uint8Array([...ascii("GIF89a"), ...le16(32), ...le16(16), 0, 0]))).toEqual({ mimeType: "image/gif", width: 32, height: 16 });
    const bmp = new Uint8Array(30);
    bmp.set(ascii("BM"));
    bmp.set(le32(100), 18);
    bmp.set(le32(-50 >>> 0), 22); // top-down bitmaps store a negative height
    expect(imageInfo(bmp)).toEqual({ mimeType: "image/bmp", width: 100, height: 50 });
    const webp = new Uint8Array(30);
    webp.set([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8X")]);
    webp.set([...le16(299), 0, ...le16(199), 0], 24);
    expect(imageInfo(webp)).toEqual({ mimeType: "image/webp", width: 300, height: 200 });
    // SOI, an APP0 segment, then SOF0 with height 120, width 160.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 120, 0, 160, 3, 0, 0, 0]);
    expect(imageInfo(jpeg)).toEqual({ mimeType: "image/jpeg", width: 160, height: 120 });
  });

  it("reads SVG sizes from width/height or the viewBox", () => {
    const svg = (s: string) => imageInfo(new TextEncoder().encode(s));
    expect(svg('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="64px" height="32"></svg>')).toMatchObject({ width: 64, height: 32 });
    expect(svg('<svg viewBox="0 0 24 12"/>')).toMatchObject({ mimeType: "image/svg+xml", width: 24, height: 12 });
    expect(svg('<svg width="48" viewBox="0 0 24 12"/>')).toMatchObject({ width: 48, height: 24 });
    expect(svg('<svg width="50%" height="2em"/>')).toMatchObject({ width: 300, height: 150 });
  });

  it("rejects anything else", () => {
    expect(imageInfo(new TextEncoder().encode("hello <svg> world"))).toBeNull();
    expect(imageInfo(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("round-trips data URLs and reads their size without decoding everything", () => {
    const big = new Uint8Array(200_000);
    big.set(fakePng(3, 2));
    const url = bytesToDataURL(big, "image/png");
    expect(url.startsWith("data:image/png;base64,iVBOR")).toBe(true);
    expect(dataURLToBytes(url)).toEqual(big);
    expect(dataURLImageInfo(url)).toEqual({ mimeType: "image/png", width: 3, height: 2 });
    expect(dataURLImageInfo(`data:image/svg+xml,${encodeURIComponent('<svg width="5" height="7"/>')}`)).toMatchObject({ width: 5, height: 7 });
  });
});

describe("image nodes", () => {
  const spec = parseSpec({
    kind: "component",
    nodes: [
      { id: "db", label: "Orders", type: "database", image: "f1", imageSize: 60 },
      { id: "api", label: "API" },
    ],
    edges: [{ from: "api", to: "db" }],
  });

  it("draws a card: the picture above a bottom-aligned label, grouped, with arrows bound to the box", async () => {
    const { elements } = await renderDiagram(spec, { diagramId: "d-img", images: { f1: { width: 200, height: 100 } } });
    const byId = new Map(elements.map((e) => [e.id, e]));
    const box = byId.get("d-img.n.db")!;
    const pic = byId.get("d-img.n.db.img")!;
    const label = byId.get("d-img.n.db.t")!;
    expect(box.type).toBe("rectangle");
    expect(pic).toMatchObject({ type: "image", fileId: "f1", status: "saved", width: 60, height: 30, frameId: "d-img.frame" });
    expect(pic.customData?.vizo).toMatchObject({ diagramId: "d-img", role: "node-image", ref: "db" });
    expect(label).toMatchObject({ containerId: box.id, verticalAlign: "bottom" });
    expect(label.y + label.height).toBeCloseTo(box.y + box.height - 5, 1);
    expect(pic.y + pic.height).toBeLessThanOrEqual(label.y);
    expect(pic.x).toBeCloseTo(box.x + (box.width - pic.width) / 2, 1);
    expect(new Set([box, pic, label].map((e) => e.groupIds?.join()))).toEqual(new Set(["d-img.n.db.grp"]));
    expect(byId.get("d-img.e.0")!.endBinding.elementId).toBe(box.id);
  });

  it("puts a picture beside a node: the node keeps its shape, arrows bind to it and room is made", async () => {
    const beside = parseSpec({
      kind: "flowchart",
      nodes: [
        { id: "a", label: "Start", shape: "terminal" },
        { id: "b", label: "Check it", shape: "decision", image: "f1", imagePlacement: "beside", imageSize: 120 },
        { id: "c", label: "Done" },
      ],
      edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }],
    });
    const { elements } = await renderDiagram(beside, { diagramId: "d-bes", images: { f1: { width: 200, height: 100 } } });
    const byId = new Map(elements.map((e) => [e.id, e]));
    const node = byId.get("d-bes.n.b")!;
    const pic = byId.get("d-bes.n.b.img")!;
    expect(node.type).toBe("diamond");
    expect(pic).toMatchObject({ type: "image", width: 120, height: 60 });
    // Right of the shape (TB), vertically centred on it, not overlapping it.
    expect(pic.x).toBeGreaterThanOrEqual(node.x + node.width);
    expect(pic.y + pic.height / 2).toBeCloseTo(node.y + node.height / 2, 0);
    expect(new Set([node, pic, byId.get("d-bes.n.b.t")!].map((e) => e.groupIds?.join()))).toEqual(new Set(["d-bes.n.b.grp"]));
    // Arrows bind to the shape, and their ends sit on its top and bottom, within its width.
    for (const [eid, end, y] of [["d-bes.e.0", "end", node.y], ["d-bes.e.1", "start", node.y + node.height]] as const) {
      const a = byId.get(eid)!;
      expect(a[`${end}Binding`].elementId).toBe(node.id);
      const p = a.points[end === "start" ? 0 : a.points.length - 1];
      expect(a.y + p[1]).toBeCloseTo(y, 0);
      expect(a.x + p[0]).toBeGreaterThan(node.x);
      expect(a.x + p[0]).toBeLessThan(node.x + node.width);
      // Still orthogonal.
      for (let i = 1; i < a.points.length; i++) {
        const [p0, p1] = [a.points[i - 1], a.points[i]];
        expect(Math.min(Math.abs(p0[0] - p1[0]), Math.abs(p0[1] - p1[1]))).toBeLessThan(0.5);
      }
    }
    // No other node overlaps the picture.
    for (const e of elements.filter((e) => e.customData?.vizo?.role === "node" && e.id !== node.id)) {
      const apart = e.x + e.width <= pic.x || pic.x + pic.width <= e.x || e.y + e.height <= pic.y || pic.y + pic.height <= e.y;
      expect(apart).toBe(true);
    }
  });

  it("puts the picture below the node in left-to-right layouts", async () => {
    const lr = parseSpec({ kind: "component", nodes: [{ id: "api", label: "API", image: "f1", imagePlacement: "beside" }, { id: "db", label: "DB", type: "database" }], edges: [{ from: "api", to: "db" }] });
    const { elements } = await renderDiagram(lr, { diagramId: "d-lr", images: { f1: { width: 100, height: 100 } } });
    const node = elements.find((e) => e.id === "d-lr.n.api")!;
    const pic = elements.find((e) => e.id === "d-lr.n.api.img")!;
    expect(pic.y).toBeGreaterThanOrEqual(node.y + node.height);
    expect(pic.x + pic.width / 2).toBeCloseTo(node.x + node.width / 2, 0);
  });

  it("refuses an image the board doesn't have", async () => {
    await expect(renderDiagram(spec, { diagramId: "d-img" })).rejects.toThrow(SpecError);
    await expect(renderDiagram(spec, { diagramId: "d-img" })).rejects.toThrow("image 'f1' is not on this board");
  });

  it("lists free images with their fileId in the board summary", () => {
    const s = summarizeScene([{ id: "i", type: "image", fileId: "abc", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, isDeleted: false }], []);
    expect(s.items).toEqual([{ id: "i", type: "image", fileId: "abc", x: 0, y: 0, w: 10, h: 10 }]);
  });
});
