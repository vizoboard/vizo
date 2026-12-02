/**
 * Server-side text measurement using real advance widths (per-mille of em)
 * extracted from Excalidraw's bundled fonts for ASCII 32..126.
 */
const W = {
  // prettier-ignore
  excalifont: [400,314,371,783,721,928,718,218,441,402,525,550,257,411,274,561,664,427,700,608,585,618,640,558,636,629,264,298,550,550,550,466,829,676,761,629,780,707,661,780,573,545,569,613,543,766,632,767,698,768,736,622,857,730,592,786,628,564,832,472,589,497,510,670,600,576,555,504,605,537,497,555,567,244,328,533,225,663,526,600,537,539,412,543,553,548,525,693,591,530,572,504,299,544,669],
  // prettier-ignore
  nunito: [261,233,405,600,600,933,701,226,326,326,451,600,233,427,233,290,600,600,600,600,600,600,600,600,600,600,233,233,600,600,600,447,947,733,679,675,747,586,551,729,764,262,331,634,548,858,741,771,637,771,673,618,607,731,694,1104,655,601,593,324,290,324,600,500,361,533,587,465,587,534,340,590,572,237,241,508,301,861,572,560,587,587,365,483,358,565,518,844,530,517,466,361,270,361,600],
  mono: null,
} as const;

export type FontKey = "excalifont" | "nunito" | "mono";

/** Excalidraw FONT_FAMILY ids. */
export const FONT_ID: Record<FontKey, number> = { excalifont: 5, nunito: 6, mono: 8 };
/** Excalidraw unitless line heights per font. */
export const LINE_HEIGHT: Record<FontKey, number> = { excalifont: 1.25, nunito: 1.35, mono: 1.25 };

/** Safety factor: overestimating avoids Excalidraw re-wrapping labels into extra lines. */
const SAFETY = 1.06;

function charWidth(font: FontKey, ch: string): number {
  if (font === "mono") return 550;
  const code = ch.codePointAt(0)!;
  if (code >= 32 && code < 127) return W[font][code - 32];
  // CJK / emoji / other: treat as wide.
  return code > 0x2e80 ? 1000 : 620;
}

export function measureLine(text: string, fontSize: number, font: FontKey): number {
  let w = 0;
  for (const ch of text) w += charWidth(font, ch);
  return (w / 1000) * fontSize * SAFETY;
}

export function measureText(text: string, fontSize: number, font: FontKey) {
  const lines = text.split("\n");
  const width = Math.max(0, ...lines.map((l) => measureLine(l, fontSize, font)));
  const height = lines.length * fontSize * LINE_HEIGHT[font];
  return { width: Math.ceil(width), height: Math.ceil(height), lines: lines.length };
}

/** Greedy word wrap so that no line exceeds maxWidth (existing newlines are kept). */
export function wrapText(text: string, fontSize: number, font: FontKey, maxWidth: number): string {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (!line || measureLine(candidate, fontSize, font) <= maxWidth) {
        line = candidate;
      } else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}
