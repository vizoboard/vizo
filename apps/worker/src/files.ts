/**
 * Board images live in R2 under boards/<boardId>/<fileId>; the BoardRoom keeps an index of them
 * (file_meta). Browsers fetch each image over HTTP when an element needs it, so opening a board
 * no longer streams every image through the WebSocket.
 */
import { bytesToDataURL, IMAGE_TYPES, imageInfo } from "@vizo/diagram";

/**
 * Largest image we store. add_image holds the image in memory to measure and hash it, so this stays
 * well inside a Worker's 128 MB. (People's uploads are smaller: Excalidraw resizes images to 1440 px
 * and refuses anything still over 4 MiB.)
 */
export const MAX_IMAGE_BYTES = 20_000_000;
/** Excalidraw file ids are SHA-1 hex; agents' are too. */
export const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Types Excalidraw accepts that imageInfo can't measure: stored, but without a size. */
const UNSIZED = new Set(["image/x-icon", "image/vnd.microsoft.icon", "image/avif", "image/jfif"]);

export interface FileMeta {
  id: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  bytes: number;
  created: number;
}

export class ImageError extends Error {
  constructor(
    message: string,
    public status: 400 | 413,
  ) {
    super(message);
  }
}

export const fileKey = (boardId: string, id: string) => `boards/${boardId}/${id}`;
export const tooLarge = () => `Image too large (max ${MAX_IMAGE_BYTES / 1e6} MB). Use a smaller or more compressed image.`;

/**
 * Store an image's bytes in R2 (write-once: an id already stored keeps its first bytes) and return
 * the metadata the BoardRoom indexes. The type comes from the bytes, not the claimed MIME type.
 */
export async function putImage(env: Env, boardId: string, id: string, bytes: Uint8Array, claimedType?: string | null): Promise<FileMeta> {
  if (!FILE_ID.test(id)) throw new ImageError("Invalid file id", 400);
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageError(tooLarge(), 413);
  const info = imageInfo(bytes);
  const claimed = claimedType?.split(";")[0].trim().toLowerCase() ?? "";
  if (!info && !UNSIZED.has(claimed)) throw new ImageError(`Not a supported image: expected ${IMAGE_TYPES}.`, 400);
  const meta: FileMeta = {
    id,
    mimeType: info?.mimeType ?? claimed,
    width: info?.width ?? null,
    height: info?.height ?? null,
    bytes: bytes.length,
    created: Date.now(),
  };
  const key = fileKey(boardId, id);
  if (!(await env.FILES.head(key))) await env.FILES.put(key, bytes, { httpMetadata: { contentType: meta.mimeType } });
  return meta;
}

/** Images as data URLs (for the proxy's export); missing ones are left out. */
export async function imagesAsDataURLs(env: Env, boardId: string, ids: string[]) {
  const out = await Promise.all(
    ids.map(async (id) => {
      const o = await env.FILES.get(fileKey(boardId, id));
      if (!o) return null;
      const mimeType = o.httpMetadata?.contentType ?? "application/octet-stream";
      return { id, mimeType, dataURL: bytesToDataURL(new Uint8Array(await o.arrayBuffer()), mimeType) };
    }),
  );
  return out.filter((f) => f !== null);
}

/** Delete keys in R2's batches of up to 1000. */
export async function deleteImages(env: Env, keys: string[]) {
  for (let i = 0; i < keys.length; i += 1000) await env.FILES.delete(keys.slice(i, i + 1000));
}

/** Every image of a board, for when the board is deleted. */
export async function deleteBoardImages(env: Env, boardId: string) {
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: `boards/${boardId}/`, cursor });
    await deleteImages(env, page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
