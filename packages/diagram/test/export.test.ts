import { describe, expect, it } from "vitest";
import { exportSvg, fontsUsed } from "../src/export/svg";
import { renderDiagram } from "../src";
import type { El } from "../src/elements";

const base = { angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, seed: 1, version: 1, versionNonce: 1, isDeleted: false, roundness: null };
const rect = (id: string, x: number, y: number, extra: Partial<El> = {}): El => ({ ...base, id, type: "rectangle", x, y, width: 100, height: 50, ...extra }) as El;

describe("exportSvg", () => {
  it("sizes the image to the content plus padding", () => {
    const { svg, width, height } = exportSvg([rect("a", 10, 20), rect("b", 210, 120)], {}, { padding: 10, scale: 2 });
    expect(width).toBe(300 + 20);
    expect(height).toBe(150 + 20);
    expect(svg).toContain('viewBox="0 0 320 170"');
    expect(svg).toContain('width="640" height="340"');
    expect(svg).toContain('fill="#ffffff"'); // background
    expect(exportSvg([rect("a", 0, 0)], {}, { background: false }).svg).not.toContain('fill="#ffffff"');
  });

  it("skips deleted elements and paints in z-order", () => {
    const { svg } = exportSvg(
      [rect("top", 0, 0, { index: "a2", strokeColor: "#ff0000" }), rect("bottom", 0, 0, { index: "a1", strokeColor: "#0000ff" }), rect("gone", 0, 0, { isDeleted: true, strokeColor: "#00ff00" })],
      {},
    );
    expect(svg).not.toContain("#00ff00");
    expect(svg.indexOf("#0000ff")).toBeLessThan(svg.indexOf("#ff0000"));
  });

  it("is deterministic: the element seed drives the hand-drawn strokes", () => {
    expect(exportSvg([rect("a", 0, 0)], {}).svg).toBe(exportSvg([rect("a", 0, 0)], {}).svg);
    expect(exportSvg([rect("a", 0, 0)], {}).svg).not.toBe(exportSvg([rect("a", 0, 0, { seed: 2 })], {}).svg);
  });

  it("renders a laid-out diagram: frame title, clipping, labels and arrowheads", async () => {
    const r = await renderDiagram(
      { kind: "flowchart", title: "Flow <1>", nodes: [{ id: "a", label: "Start & go" }, { id: "b", label: "End" }], edges: [{ from: "a", to: "b", label: "next" }] } as any,
      { diagramId: "d-test01" },
    );
    const { svg } = exportSvg(r.elements, {});
    expect(svg).toContain(">Flow &lt;1&gt;</text>"); // frame name, escaped
    expect(svg).toContain(">Start &amp; go</text>");
    expect(svg).toContain('clip-path="url(#frame-clip-0)"');
    expect(svg).toContain("<mask id=\"mask-d-test01."); // arrow label cut-out
    expect(fontsUsed(r.elements).has(2)).toBe(true); // Helvetica for the frame title
  });

  it("embeds images and font CSS", () => {
    const img = { ...base, id: "i", type: "image", x: 0, y: 0, width: 40, height: 30, fileId: "f1", scale: [1, 1] } as unknown as El;
    const { svg } = exportSvg([img], { f1: { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA" } }, { fontCss: "@font-face{font-family:X}" });
    expect(svg).toContain('href="data:image/png;base64,AAAA"');
    expect(svg).toContain('<use href="#image-f1"');
    expect(svg).toContain("@font-face{font-family:X}");
  });
});
