import { useMemo, useState } from "react";
import { exportToBlob, getCommonBounds } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { Modal } from "./Dialogs";

/** Excalidraw's own export padding (DEFAULT_EXPORT_PADDING), so sizes match its Export image dialog. */
const PADDING = 10;
/** Largest canvas side and area Chrome/Firefox will draw; Safari on iOS allows less. */
const MAX_SIDE = 16384;
const MAX_AREA = 16384 * 16384;

type Size = 1 | 2 | 3 | "custom";
const SIZES: Size[] = [1, 2, 3, "custom"];

const isFrame = (e: { type: string }) => e.type === "frame" || e.type === "magicframe";

/**
 * PNG export with a choice of output size: 1×/2×/3× or an exact pixel width/height.
 * `copy` mode (opened by "Copy to clipboard as PNG") makes copying the main action.
 */
export function ExportPngDialog({ excal, title, mode = "export", onClose }: { excal: ExcalidrawImperativeAPI; title: string; mode?: "export" | "copy"; onClose: () => void }) {
  const st = excal.getAppState();
  const hasSelection = Object.keys(st.selectedElementIds).length > 0;
  const [onlySelected, setOnlySelected] = useState(hasSelection);
  const [background, setBackground] = useState(st.exportBackground ?? true);
  const [dark, setDark] = useState(st.theme === "dark");
  const [size, setSize] = useState<Size>(() => {
    const saved = localStorage.getItem("vizo:pngSize");
    return saved === "custom" ? "custom" : ([1, 2, 3].includes(Number(saved)) ? Number(saved) : 2) as Size;
  });
  const [busy, setBusy] = useState<"download" | "copy" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // What gets exported, and its size at 1× (the same bounds Excalidraw's exporter uses).
  const target = useMemo(() => {
    const all = excal.getSceneElements();
    if (!onlySelected) {
      const [minX, minY, maxX, maxY] = getCommonBounds(all);
      return { elements: all, frame: null, w: maxX - minX + PADDING * 2, h: maxY - minY + PADDING * 2 };
    }
    const sel = st.selectedElementIds;
    const frames = new Set(all.filter((e) => sel[e.id] && isFrame(e)).map((e) => e.id));
    const elements = all.filter(
      (e) => sel[e.id] || ("containerId" in e && e.containerId && sel[e.containerId]) || (e.frameId && frames.has(e.frameId)),
    );
    // A single selected frame exports clipped to the frame, like Excalidraw does.
    const selected = all.filter((e) => sel[e.id]);
    const frame = selected.length === 1 && isFrame(selected[0]) ? (selected[0] as any) : null;
    if (frame) return { elements, frame, w: frame.width, h: frame.height };
    const [minX, minY, maxX, maxY] = getCommonBounds(elements);
    return { elements, frame: null, w: maxX - minX + PADDING * 2, h: maxY - minY + PADDING * 2 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlySelected]);

  // Custom size: the side the user last typed is exact, the other follows the aspect ratio.
  const [custom, setCustom] = useState<{ axis: "w" | "h"; px: number }>(() => ({ axis: "w", px: Math.round(target.w * 2) }));
  const scale = size !== "custom" ? size : custom.axis === "w" ? custom.px / target.w : custom.px / target.h;
  const outW = size === "custom" && custom.axis === "w" ? custom.px : Math.round(target.w * scale);
  const outH = size === "custom" && custom.axis === "h" ? custom.px : Math.round(target.h * scale);
  const tooSmall = outW < 1 || outH < 1;
  const tooBig = outW > MAX_SIDE || outH > MAX_SIDE || outW * outH > MAX_AREA;
  const empty = target.elements.length === 0;

  const pick = (s: Size) => {
    setSize(s);
    localStorage.setItem("vizo:pngSize", String(s));
  };
  const typeSize = (v: string, axis: "w" | "h") => setCustom({ axis, px: Math.max(0, Math.round(Number(v) || 0)) });

  const render = () =>
    exportToBlob({
      elements: target.elements,
      files: excal.getFiles(),
      exportingFrame: target.frame,
      exportPadding: PADDING,
      mimeType: "image/png",
      appState: { exportBackground: background, viewBackgroundColor: st.viewBackgroundColor, exportWithDarkMode: dark, exportEmbedScene: false },
      getDimensions: () => ({ width: outW, height: outH, scale }),
    });

  const run = async (kind: "download" | "copy") => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "copy") {
        // Pass the promise so Safari keeps the user gesture while the image renders.
        await navigator.clipboard.write([new ClipboardItem({ "image/png": render() })]);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      } else {
        const url = URL.createObjectURL(await render());
        const a = document.createElement("a");
        a.href = url;
        a.download = `${(title || "board").replace(/[\\/:*?"<>|]+/g, "-")}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
    } catch (e) {
      setError(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title={mode === "copy" ? "Copy as PNG" : "Export PNG"} onClose={onClose}>
      <div className="export-png">
        <label className="check">
          <input type="checkbox" checked={onlySelected} disabled={!hasSelection} onChange={(e) => setOnlySelected(e.target.checked)} /> Only selected
        </label>
        <label className="check">
          <input type="checkbox" checked={background} onChange={(e) => setBackground(e.target.checked)} /> Background
        </label>
        <label className="check">
          <input type="checkbox" checked={dark} onChange={(e) => setDark(e.target.checked)} /> Dark mode
        </label>

        <label>Size</label>
        <div className="seg" role="radiogroup">
          {SIZES.map((s) => (
            <button key={s} role="radio" aria-checked={size === s} className={size === s ? "on" : ""} onClick={() => pick(s)}>
              {s === "custom" ? "Custom" : `${s}×`}
            </button>
          ))}
        </div>
        {size === "custom" ? (
          <div className="row gap custom-size">
            <input type="number" min={1} value={outW || ""} onChange={(e) => typeSize(e.target.value, "w")} aria-label="Width in pixels" />
            <span className="muted">×</span>
            <input type="number" min={1} value={outH || ""} onChange={(e) => typeSize(e.target.value, "h")} aria-label="Height in pixels" />
            <span className="muted small">px, keeps proportions</span>
          </div>
        ) : (
          <p className="muted small">
            {outW} × {outH} px
          </p>
        )}
        {tooBig && <p className="error small">Too large for the browser to draw (max {MAX_SIDE.toLocaleString()} px per side). Pick a smaller size.</p>}
        {empty && <p className="error small">Nothing to export.</p>}
        {error && <p className="error small">{error}</p>}

        <div className="row gap end">
          <button className={`btn${mode === "copy" ? " primary" : ""}`} disabled={!!busy || tooBig || tooSmall || empty} onClick={() => run("copy")}>
            {copied ? "Copied" : busy === "copy" ? "Copying…" : "Copy to clipboard"}
          </button>
          <button className={`btn${mode === "copy" ? "" : " primary"}`} disabled={!!busy || tooBig || tooSmall || empty} onClick={() => run("download")}>
            {busy === "download" ? "Exporting…" : "Download PNG"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
