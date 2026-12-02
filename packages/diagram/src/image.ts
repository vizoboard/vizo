/**
 * Images: sniff type and pixel size from file bytes, and convert to/from data URLs.
 * DOM-free so the Worker and the vizo-mcp proxy share it.
 */

export interface ImageInfo {
  mimeType: string;
  width: number;
  height: number;
}

export const IMAGE_TYPES = "PNG, JPEG, GIF, WebP, BMP or SVG";

/** Type and natural size of an image, from its bytes (not its claimed MIME type); null if unrecognised. */
export function imageInfo(b: Uint8Array): ImageInfo | null {
  const u16 = (i: number, le = false) => (le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
  const u32 = (i: number, le = false) => (le ? (u16(i, true) | (u16(i + 2, true) << 16)) >>> 0 : ((u16(i) << 16) | u16(i + 2)) >>> 0);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  const ok = (mimeType: string, width: number, height: number) => (width > 0 && height > 0 ? { mimeType, width, height } : null);

  if (b.length >= 24 && u32(0) === 0x89504e47 && ascii(12, 4) === "IHDR") return ok("image/png", u32(16), u32(20));
  if (b.length >= 10 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return ok("image/gif", u16(6, true), u16(8, true));
  if (b.length >= 26 && ascii(0, 2) === "BM") {
    const h = u32(22, true) | 0;
    return ok("image/bmp", u32(18, true) | 0, Math.abs(h));
  }
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 ") return ok("image/webp", u16(26, true) & 0x3fff, u16(28, true) & 0x3fff);
    if (chunk === "VP8L") {
      const bits = u32(21, true);
      return ok("image/webp", (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return ok("image/webp", 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16)));
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // Walk the JPEG segments to the first start-of-frame marker.
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok("image/jpeg", u16(i + 7), u16(i + 5));
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        i += 2;
        continue;
      }
      i += 2 + u16(i + 2);
    }
    return null;
  }
  return svgInfo(b);
}

/** SVG size from width/height (in px or unitless), else the viewBox, else the browser default 300×150. */
function svgInfo(b: Uint8Array): ImageInfo | null {
  const head = new TextDecoder().decode(b.subarray(0, 8192));
  const tag = head.match(/<svg\b[^>]*>/i)?.[0];
  if (!tag || !/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg\b/i.test(head)) return null;
  const attr = (n: string) => tag.match(new RegExp(`\\s${n}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
  const px = (v?: string) => (v && /^\s*[\d.]+(px)?\s*$/.test(v) ? parseFloat(v) : undefined);
  const vb = attr("viewBox")?.trim().split(/[\s,]+/).map(Number);
  const [vw, vh] = vb && vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? [vb[2], vb[3]] : [undefined, undefined];
  let w = px(attr("width"));
  let h = px(attr("height"));
  if (w && !h && vw && vh) h = (w * vh) / vw;
  if (h && !w && vw && vh) w = (h * vw) / vh;
  return { mimeType: "image/svg+xml", width: w ?? vw ?? 300, height: h ?? vh ?? 150 };
}

export function dataURLToBytes(dataURL: string): Uint8Array {
  const m = dataURL.match(/^data:[^,]*?(;base64)?,/);
  if (!m) throw new Error("not a data: URL");
  const body = dataURL.slice(m[0].length);
  if (!m[1]) return new TextEncoder().encode(decodeURIComponent(body));
  // Large images arrive this way, so avoid extra copies: no whitespace pass unless there is whitespace,
  // and decode straight to bytes where the runtime has Uint8Array.fromBase64.
  const b64 = /\s/.test(body) ? body.replace(/\s+/g, "") : body;
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (fromBase64) return fromBase64(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToDataURL(b: Uint8Array, mimeType: string): string {
  let bin = "";
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return `data:${mimeType};base64,${btoa(bin)}`;
}

/** Image info from a stored data URL, decoding only as much as the format needs. */
export function dataURLImageInfo(dataURL: string): ImageInfo | null {
  const comma = dataURL.indexOf(",");
  if (comma < 0) return null;
  // 64 KiB of image covers PNG/GIF/WebP/BMP/SVG headers and most JPEG metadata.
  const headChars = 87_384; // multiple of 4 → whole base64 groups
  if (dataURL.length - comma > headChars * 1.5 && dataURL.slice(0, comma).endsWith(";base64")) {
    const head = imageInfo(dataURLToBytes(dataURL.slice(0, comma + 1 + headChars)));
    if (head) return head;
  }
  return imageInfo(dataURLToBytes(dataURL));
}
