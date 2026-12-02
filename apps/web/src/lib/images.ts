/**
 * Board images over HTTP: fetch the ones elements use (a few at a time) and upload the ones
 * inserted here. The WebSocket only carries elements; an image element whose file hasn't arrived
 * yet shows Excalidraw's placeholder until it does.
 */
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import { ApiError, shareTokenFromUrl } from "./api";

const PARALLEL = 4;
/** Retry delays for an image that isn't there yet (its uploader may still be sending it). */
const RETRY_MS = [2_000, 5_000, 15_000, 45_000];

const fileUrl = (boardId: string, id: string) => `/api/boards/${boardId}/files/${encodeURIComponent(id)}`;

function headers(): HeadersInit {
  const share = shareTokenFromUrl();
  return share ? { "X-Share-Token": share } : {};
}

const blobToDataURL = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });

export class ImageSync {
  /** Ids this browser has (fetched, uploaded, or being uploaded): never fetched or uploaded again. */
  readonly have = new Set<string>();
  private queued = new Set<string>();
  private waiting = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  private tries = new Map<string, number>();
  private active = 0;
  private closed = false;

  constructor(
    private boardId: string,
    private add: (files: BinaryFileData[]) => void,
    private onError: (message: string) => void,
  ) {}

  /** Fetch every image these elements show that this browser doesn't have yet. */
  want(elements: readonly any[]) {
    for (const e of elements) {
      if (e.type !== "image" || e.isDeleted || !e.fileId) continue;
      const id = e.fileId as string;
      if (this.have.has(id) || this.queued.has(id) || this.waiting.has(id)) continue;
      this.queued.add(id);
    }
    this.pump();
  }

  /** The server says `id` was just stored: fetch it now if we were waiting for it. */
  ready(id: string) {
    if (!this.waiting.has(id)) return;
    clearTimeout(this.waiting.get(id));
    this.waiting.delete(id);
    this.queued.add(id);
    this.pump();
  }

  /** Send images inserted in this browser. */
  upload(files: readonly BinaryFileData[]) {
    for (const f of files) {
      if (this.have.has(f.id) || !f.dataURL) continue;
      this.have.add(f.id);
      void this.send(f, 0);
    }
  }

  close() {
    this.closed = true;
    for (const t of this.waiting.values()) clearTimeout(t);
  }

  private async send(f: BinaryFileData, attempt: number) {
    try {
      const blob = await (await fetch(f.dataURL)).blob();
      const res = await fetch(fileUrl(this.boardId, f.id), {
        method: "PUT",
        body: blob,
        headers: { ...headers(), "Content-Type": f.mimeType },
        credentials: "same-origin",
      });
      if (res.ok) return;
      const msg = await res.json().then((j: any) => j.error as string).catch(() => res.statusText);
      throw new ApiError(res.status, msg);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      // Network trouble or a server error: try again. A refusal (too large, not an image) won't change.
      if ((status === 0 || status >= 500) && attempt < 3 && !this.closed) {
        setTimeout(() => this.send(f, attempt + 1), RETRY_MS[attempt]);
        return;
      }
      this.onError(`Couldn't upload an image: ${e instanceof Error ? e.message : e}`);
    }
  }

  private pump() {
    while (this.active < PARALLEL && this.queued.size && !this.closed) {
      const id = this.queued.values().next().value as string;
      this.queued.delete(id);
      this.active++;
      void this.fetchOne(id).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  private async fetchOne(id: string) {
    try {
      const res = await fetch(fileUrl(this.boardId, id), { headers: headers(), credentials: "same-origin" });
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      const blob = await res.blob();
      const dataURL = await blobToDataURL(blob);
      this.have.add(id);
      this.add([{ id, mimeType: (blob.type || "image/png") as any, dataURL: dataURL as any, created: Date.now() } as BinaryFileData]);
    } catch {
      // Not there yet (or a hiccup): wait for the server's "file" notice, with a slow retry as backup.
      const tries = (this.tries.get(id) ?? 0) + 1;
      this.tries.set(id, tries);
      const retry = tries <= RETRY_MS.length && !this.closed;
      this.waiting.set(id, retry ? setTimeout(() => this.ready(id), RETRY_MS[tries - 1]) : undefined);
    }
  }
}
