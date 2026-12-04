/**
 * "Download all" and "Import": boards as standard .excalidraw files (images inlined as data URLs),
 * zipped in the browser so the Worker only serves elements and image bytes it already stores.
 * The same files open at excalidraw.com and import into any Vizo, including a self-hosted one.
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { api, ApiError, type BoardInfo } from "./api";

type Progress = (text: string) => void;

interface ExcalidrawFile {
  type: "excalidraw";
  version: 2;
  source: string;
  elements: any[];
  appState: { name?: string; viewBackgroundColor: string; gridSize: null };
  files: Record<string, { id: string; mimeType: string; dataURL: string; created: number }>;
}

const README = `Your Vizo boards, one .excalidraw file each, with their images inside.

- Import them into Vizo (Boards → Import), including a Vizo you host yourself: https://github.com/vizoboard/vizo
- Or open any of them at https://excalidraw.com (menu → Open).
`;

const blobToDataURL = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });

/** A file name from a board title: safe on every OS, unique within the zip. */
function fileName(title: string, taken: Set<string>): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Untitled board";
  let name = `${base}.excalidraw`;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} (${i}).excalidraw`;
  taken.add(name.toLowerCase());
  return name;
}

async function boardFile(b: BoardInfo): Promise<ExcalidrawFile> {
  const elements = await api<any[]>(`/api/boards/${b.id}/elements`);
  const files: ExcalidrawFile["files"] = {};
  const ids = [...new Set(elements.filter((e) => e.type === "image" && e.fileId).map((e) => e.fileId as string))];
  for (const id of ids) {
    const res = await fetch(`/api/boards/${b.id}/files/${encodeURIComponent(id)}`, { credentials: "same-origin" });
    if (!res.ok) continue; // a missing image shows Excalidraw's placeholder, as it does on the board
    const blob = await res.blob();
    files[id] = { id, mimeType: blob.type || "image/png", dataURL: await blobToDataURL(blob), created: Date.now() };
  }
  return {
    type: "excalidraw",
    version: 2,
    source: location.origin,
    elements,
    appState: { name: b.title, viewBackgroundColor: "#ffffff", gridSize: null },
    files,
  };
}

/** Builds vizo-boards-<date>.zip of every board and saves it. */
export async function downloadAll(boards: BoardInfo[], progress: Progress) {
  const zip: Zippable = { "README.txt": strToU8(README) };
  const taken = new Set<string>();
  for (const [i, b] of boards.entries()) {
    progress(`Preparing ${i + 1} of ${boards.length}…`);
    zip[fileName(b.title, taken)] = strToU8(JSON.stringify(await boardFile(b)));
  }
  progress("Zipping…");
  const bytes = zipSync(zip, { level: 6 });
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `vizo-boards-${new Date().toISOString().slice(0, 10)}.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The .excalidraw scenes in the chosen files: .excalidraw/.json files, or .zip files holding them. */
async function scenesIn(files: File[]): Promise<{ title: string; scene: ExcalidrawFile }[]> {
  const out: { title: string; scene: ExcalidrawFile }[] = [];
  const add = (name: string, text: string) => {
    let scene: any;
    try {
      scene = JSON.parse(text);
    } catch {
      return;
    }
    if (scene?.type !== "excalidraw" || !Array.isArray(scene.elements)) return;
    // Vizo's export keeps the exact title in appState.name; file names lose characters like ":" and "/".
    const fromName = name.split("/").pop()!.replace(/\.(excalidraw|json)$/i, "");
    const title = (typeof scene.appState?.name === "string" && scene.appState.name.trim()) || fromName || "Imported board";
    out.push({ title, scene });
  };
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      const entries = unzipSync(new Uint8Array(await f.arrayBuffer()), { filter: (e) => /\.(excalidraw|json)$/i.test(e.name) && !e.name.startsWith("__MACOSX/") });
      for (const [name, data] of Object.entries(entries)) add(name, strFromU8(data));
    } else {
      add(f.name, await f.text());
    }
  }
  return out;
}

/** Creates one board per scene: images first, then the elements. Returns how many boards were made. */
export async function importFiles(files: File[], progress: Progress): Promise<number> {
  const scenes = await scenesIn(files);
  if (!scenes.length) throw new Error("No Excalidraw boards found. Choose .excalidraw files or a zip from “Download all”.");
  for (const [i, { title, scene }] of scenes.entries()) {
    progress(`Importing ${i + 1} of ${scenes.length}…`);
    const elements = scene.elements.filter((e: any) => e && !e.isDeleted);
    const board = await api<BoardInfo>("/api/boards", { method: "POST", json: { title } });
    const used = new Set(elements.filter((e: any) => e.type === "image" && e.fileId).map((e: any) => e.fileId as string));
    for (const f of Object.values(scene.files ?? {})) {
      if (!used.has(f.id) || !f.dataURL) continue;
      const blob = await (await fetch(f.dataURL)).blob();
      const res = await fetch(`/api/boards/${board.id}/files/${encodeURIComponent(f.id)}`, {
        method: "PUT",
        body: blob,
        headers: { "Content-Type": f.mimeType },
        credentials: "same-origin",
      });
      if (!res.ok) {
        const msg = await res.json().then((j: any) => j.error as string).catch(() => res.statusText);
        throw new ApiError(res.status, `“${title}”: ${msg}`);
      }
    }
    await api(`/api/boards/${board.id}/elements`, { method: "PUT", body: JSON.stringify(elements), headers: { "Content-Type": "application/json" } });
  }
  return scenes.length;
}
