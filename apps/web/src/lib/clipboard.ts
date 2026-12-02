/**
 * Clipboard behaviour Excalidraw doesn't offer, installed while a board is open:
 *
 * - Copying a single image (context-menu Copy or Cmd/Ctrl+C) puts the picture itself on the
 *   clipboard as a PNG, alongside Excalidraw's own data, so other apps paste an image instead of
 *   JSON with a base64 data URL in it.
 * - Pasting that back into a board still pastes the element (same size, crop and file), not a new
 *   image: when the clipboard holds Excalidraw's data as well as an image, the image is dropped.
 * - "Copy to clipboard as PNG" (context menu or Shift+Alt+C) opens the size dialog instead of
 *   copying straight away.
 */
import type { BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

const CLIPBOARD_TYPE = "excalidraw/clipboard"; // Excalidraw's EXPORT_DATA_TYPES.excalidrawClipboard

type El = ReturnType<ExcalidrawImperativeAPI["getSceneElements"]>[number] & { fileId?: string; crop?: Crop | null };
type Crop = { x: number; y: number; width: number; height: number };

/** The one selected element, if it is an image whose file this browser has. */
function selectedImage(excal: ExcalidrawImperativeAPI): { el: El; file: BinaryFileData } | null {
  const sel = excal.getAppState().selectedElementIds;
  const picked = excal.getSceneElements().filter((e) => sel[e.id]) as El[];
  if (picked.length !== 1 || picked[0].type !== "image" || !picked[0].fileId) return null;
  const file = excal.getFiles()[picked[0].fileId];
  return file?.dataURL ? { el: picked[0], file } : null;
}

/** The image as a PNG, cropped like the element. */
async function imagePng({ el, file }: { el: El; file: BinaryFileData }): Promise<Blob> {
  if (file.mimeType === "image/png" && !el.crop) return (await fetch(file.dataURL)).blob();
  const img = new Image();
  img.src = file.dataURL;
  await img.decode();
  // SVGs without an intrinsic size report 0: use the element's size, sharp on high-DPI screens.
  const nw = img.naturalWidth || Math.round(el.width * 2);
  const nh = img.naturalHeight || Math.round(el.height * 2);
  const c = el.crop ?? { x: 0, y: 0, width: nw, height: nh };
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(c.width));
  canvas.height = Math.max(1, Math.round(c.height));
  canvas.getContext("2d")!.drawImage(img, c.x, c.y, c.width, c.height, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encoding failed"))), "image/png"));
}

/** Excalidraw's clipboard JSON for one image element (what its own Copy writes). */
const clipboardJson = ({ el, file }: { el: El; file: BinaryFileData }) =>
  JSON.stringify({ type: CLIPBOARD_TYPE, elements: [{ ...el, frameId: null }], files: { [file.id]: file } });

function copyImage(image: { el: El; file: BinaryFileData }, onError: (msg: string) => void) {
  // Built synchronously, with promises, so Safari keeps the user gesture while the PNG encodes.
  const item = new ClipboardItem({
    "text/plain": new Blob([clipboardJson(image)], { type: "text/plain" }),
    "image/png": imagePng(image),
  });
  navigator.clipboard.write([item]).catch((e) => onError(`Couldn't copy the image: ${e instanceof Error ? e.message : e}`));
}

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT");

export function installClipboardOverrides(
  excal: ExcalidrawImperativeAPI,
  root: HTMLElement,
  opts: { openCopyAsPng: () => void; onError: (msg: string) => void },
): () => void {
  const closeMenu = () => excal.updateScene({ appState: { contextMenu: null } as any });
  const inBoard = (t: EventTarget | null) => t instanceof Node && root.contains(t);

  // Context menu items: Excalidraw renders <li data-testid={actionName}> and runs the action on click.
  const onClick = (e: MouseEvent) => {
    const li = (e.target as Element | null)?.closest?.("li[data-testid]");
    if (!li || !inBoard(li)) return;
    const action = li.getAttribute("data-testid");
    if (action === "copyAsPng") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      opts.openCopyAsPng();
    } else if (action === "copy") {
      const image = selectedImage(excal);
      if (!image) return;
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      copyImage(image, opts.onError);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Excalidraw's copyAsPng shortcut: Shift+Alt+C.
    if (e.code !== "KeyC" || !e.altKey || !e.shiftKey || e.metaKey || e.ctrlKey || isTyping(e.target) || !inBoard(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    opts.openCopyAsPng();
  };

  const onCopy = (e: ClipboardEvent) => {
    if (isTyping(document.activeElement) || !inBoard(document.activeElement)) return;
    const image = selectedImage(excal);
    if (!image) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    copyImage(image, opts.onError);
  };

  // A paste with Excalidraw's data and an image (e.g. our copy above): let Excalidraw paste the
  // element, by handing it the same paste without the image.
  const onPaste = (e: ClipboardEvent) => {
    const data = e.clipboardData;
    if (!e.isTrusted || !data?.files.length || isTyping(document.activeElement)) return;
    const text = data.getData("text/plain");
    if (!text.includes(`"${CLIPBOARD_TYPE}"`)) return;
    try {
      if (JSON.parse(text)?.type !== CLIPBOARD_TYPE) return;
    } catch {
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    const only = new DataTransfer();
    only.setData("text/plain", text);
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: only, bubbles: true, cancelable: true }));
  };

  // Capture on window, so these run before Excalidraw's own listeners (on the document and its root).
  window.addEventListener("click", onClick, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("copy", onCopy, true);
  window.addEventListener("paste", onPaste, true);
  return () => {
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("copy", onCopy, true);
    window.removeEventListener("paste", onPaste, true);
  };
}
