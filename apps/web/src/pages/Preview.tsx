/**
 * /dev/preview — renders every sample spec (sketch + clean) locally for visual QA of the layout engine.
 */
import { useEffect, useState } from "react";
import { Excalidraw, restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { generateNKeysBetween, renderDiagram, samples, type El } from "@vizo/diagram";

export function Preview() {
  const [excal, setExcal] = useState<ExcalidrawImperativeAPI | null>(null);
  useEffect(() => {
    if (!excal) return;
    (async () => {
      const all: El[] = [];
      let y = 0;
      for (const [name, spec] of Object.entries(samples)) {
        let x = 0;
        let rowH = 0;
        for (const style of ["sketch", "clean"] as const) {
          const r = await renderDiagram({ ...spec, style, title: `${name} · ${style}` } as any, { diagramId: `${name}-${style}`, origin: { x, y } });
          all.push(...r.elements);
          x = r.bounds.maxX + 120;
          rowH = Math.max(rowH, r.bounds.maxY - r.bounds.minY);
        }
        y += rowH + 160;
      }
      const keys = generateNKeysBetween(null, null, all.length);
      all.forEach((e, i) => (e.index = keys[i]));
      (window as any).__vizoPreview = all;
      excal.updateScene({ elements: restoreElements(all as any, null) });
      excal.scrollToContent(undefined, { fitToContent: true });
    })().catch((e) => console.error(e));
  }, [excal]);
  return (
    <div className="board-page">
      <Excalidraw excalidrawAPI={setExcal} />
    </div>
  );
}
