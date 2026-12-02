import { arrow, boundText, fitContainer, INK, PALETTE, shape, text, type El, type Look } from "../elements";
import { measureText, wrapText } from "../text";
import type { SequenceSpec } from "../schema";

type Ctx = { idPrefix: string; look: Look; cd: (role: string, ref: string) => Record<string, any> };

const HEAD_H = 64;
const MSG_FONT = 16;
const FRAG_HEADER = 30;

export function layoutSequence(spec: SequenceSpec, ctx: Ctx): El[] {
  const { font, roughness } = ctx.look;
  const P = spec.participants;
  const idx = new Map(P.map((p, i) => [p.id, i]));

  // Participant box sizes.
  const boxes = P.map((p) => {
    const lbl = wrapText(p.label, 18, font, 200);
    const m = measureText(lbl, 18, font);
    const kind = p.type === "actor" || p.type === "database" ? "ellipse" : "rectangle";
    const fit = fitContainer(kind, m.width, m.height, 18, 10);
    return { lbl, kind: kind as "ellipse" | "rectangle", w: Math.max(130, fit.w), h: Math.max(HEAD_H, fit.h) };
  });
  const headH = Math.max(...boxes.map((b) => b.h));

  // Column gaps: ensure each message label fits between its endpoints.
  const gaps = P.map((_, i) => (i === 0 ? 0 : Math.max(boxes[i - 1].w / 2 + boxes[i].w / 2 + 50, 180)));
  const msgLabels = spec.messages.map((m) => (m.label ? wrapText(m.label, MSG_FONT, font, 320) : ""));
  const order = spec.messages.map((_, i) => i).sort((a, b) => span(a) - span(b));
  function span(i: number) {
    const m = spec.messages[i];
    return Math.abs(idx.get(m.from)! - idx.get(m.to)!);
  }
  for (const i of order) {
    const m = spec.messages[i];
    const a = idx.get(m.from)!;
    const b = idx.get(m.to)!;
    const lw = msgLabels[i] ? measureText(msgLabels[i], MSG_FONT, font).width : 0;
    if (a === b) {
      // self-message label sits to the right; widen next gap.
      if (a + 1 < P.length) gaps[a + 1] = Math.max(gaps[a + 1], lw + 90);
      continue;
    }
    const [lo, hi] = a < b ? [a, b] : [b, a];
    let cur = 0;
    for (let k = lo + 1; k <= hi; k++) cur += gaps[k];
    const need = lw + 60;
    if (cur < need) gaps[hi] += need - cur;
  }
  const cx: number[] = [];
  let acc = boxes[0].w / 2;
  for (let i = 0; i < P.length; i++) {
    acc += gaps[i];
    cx.push(acc);
  }

  // Vertical rows.
  const fragStarts = new Map<number, number>();
  for (const f of spec.fragments ?? []) fragStarts.set(f.fromMessage, (fragStarts.get(f.fromMessage) ?? 0) + 1);
  const notesAfter = new Map<number, NonNullable<SequenceSpec["notes"]>>();
  for (const n of spec.notes ?? []) {
    const list = notesAfter.get(n.afterMessage) ?? [];
    list.push(n);
    notesAfter.set(n.afterMessage, list);
  }

  const els: El[] = [];
  const msgY: { top: number; bottom: number }[] = [];
  let y = headH + 40;

  const emitNotes = (after: number) => {
    for (const [k, n] of (notesAfter.get(after) ?? []).entries()) {
      const xs = n.over.map((o) => cx[idx.get(o)!]);
      const wrapped = wrapText(n.text, 16, font, 260);
      const m = measureText(wrapped, 16, font);
      const fit = fitContainer("rectangle", m.width, m.height, 12, 8);
      const w = Math.max(fit.w, Math.max(...xs) - Math.min(...xs) + 120);
      const x = (Math.min(...xs) + Math.max(...xs)) / 2 - w / 2;
      const id = `${ctx.idPrefix}.note.${after + 1}.${k}`;
      const s = shape("rectangle", id, x, y, w, fit.h, {
        backgroundColor: PALETTE.yellow[1],
        roughness,
        customData: ctx.cd("note", `${after}.${k}`),
      });
      els.push(s, boundText(s, wrapped, { fontSize: 16, font }));
      y += fit.h + 20;
    }
  };

  emitNotes(-1);
  spec.messages.forEach((m, i) => {
    y += (fragStarts.get(i) ?? 0) * FRAG_HEADER;
    const a = idx.get(m.from)!;
    const b = idx.get(m.to)!;
    const lbl = msgLabels[i];
    const lm = lbl ? measureText(lbl, MSG_FONT, font) : { width: 0, height: 0 };
    const top = y;
    const id = `${ctx.idPrefix}.m.${i}`;
    const grp = [`${id}.grp`];
    const type = m.type ?? "sync";
    const common = {
      strokeStyle: type === "return" ? ("dashed" as const) : ("solid" as const),
      endArrowhead: type === "sync" ? ("triangle" as const) : ("arrow" as const),
      roughness,
      groupIds: grp,
      customData: ctx.cd("message", String(i)),
    };
    if (a === b) {
      const ay = y + Math.max(lm.height - 6, 0);
      els.push(
        arrow(
          id,
          [
            [cx[a], ay],
            [cx[a] + 50, ay],
            [cx[a] + 50, ay + 34],
            [cx[a] + 4, ay + 34],
          ],
          common,
        ),
      );
      if (lbl) els.push(text(`${id}.t`, cx[a] + 60, ay + 17 - lm.height / 2, lbl, { fontSize: MSG_FONT, font, groupIds: grp, customData: ctx.cd("message-label", String(i)) }));
      y = ay + 34 + 26;
    } else {
      const ay = y + lm.height + 6;
      const dir = Math.sign(cx[b] - cx[a]);
      els.push(arrow(id, [[cx[a], ay], [cx[b] - dir * 2, ay]], common));
      if (lbl)
        els.push(
          text(`${id}.t`, (cx[a] + cx[b]) / 2 - lm.width / 2, y, lbl, {
            fontSize: MSG_FONT,
            font,
            textAlign: "center",
            groupIds: grp,
            customData: ctx.cd("message-label", String(i)),
          }),
        );
      y = ay + 30;
    }
    msgY.push({ top, bottom: y - 12 });
    emitNotes(i);
  });

  const bottom = y + 20;

  // Fragments (drawn under messages: unshift).
  const frags = spec.fragments ?? [];
  const fragEls: El[] = [];
  frags.forEach((f, k) => {
    const involved = new Set<number>();
    for (let i = f.fromMessage; i <= f.toMessage; i++) {
      involved.add(idx.get(spec.messages[i].from)!);
      involved.add(idx.get(spec.messages[i].to)!);
    }
    const inner = frags.filter((g, j) => j !== k && g.fromMessage >= f.fromMessage && g.toMessage <= f.toMessage && !(g.fromMessage === f.fromMessage && g.toMessage === f.toMessage && j < k)).length;
    const margin = 30 + inner * 14;
    const xs = [...involved].map((i) => cx[i]);
    const x1 = Math.min(...xs) - margin - 40;
    const x2 = Math.max(...xs) + margin + 70;
    // Fragments starting on the same message stack: earlier-listed = outer.
    const startsHere = frags.filter((g, j) => g.fromMessage === f.fromMessage && j <= k).length;
    const top = msgY[f.fromMessage].top - FRAG_HEADER * (fragStarts.get(f.fromMessage)! - startsHere + 1) - 4;
    const bot = msgY[f.toMessage].bottom + 8 + inner * 8;
    const id = `${ctx.idPrefix}.f.${k}`;
    fragEls.push(
      shape("rectangle", id, x1, top, x2 - x1, bot - top, {
        strokeColor: PALETTE.gray[4],
        strokeWidth: 1,
        rounded: false,
        roughness,
        customData: ctx.cd("fragment", String(k)),
      }),
    );
    const head = `${f.type}${f.label ? ` [${f.label}]` : ""}`;
    fragEls.push(text(`${id}.t`, x1 + 8, top + 4, head, { fontSize: 16, font, strokeColor: PALETTE.gray[4], customData: ctx.cd("fragment-label", String(k)) }));
  });

  // Participants + lifelines.
  const headEls: El[] = [];
  P.forEach((p, i) => {
    const b = boxes[i];
    const id = `${ctx.idPrefix}.p.${p.id}`;
    const color = PALETTE[p.type === "actor" ? "pink" : p.type === "database" ? "cyan" : p.type === "external" ? "gray" : "blue"];
    const s = shape(b.kind, id, cx[i] - b.w / 2, (headH - b.h) / 2, b.w, b.h, {
      backgroundColor: color[1],
      roughness,
      customData: ctx.cd("participant", p.id),
    });
    headEls.push(s, boundText(s, b.lbl, { fontSize: 18, font, strokeColor: INK }));
    headEls.push(
      arrow(`${id}.life`, [[cx[i], headH], [cx[i], bottom]], {
        kind: "line",
        strokeStyle: "dashed",
        strokeWidth: 1,
        strokeColor: PALETTE.gray[3],
        roughness: 0,
        customData: ctx.cd("lifeline", p.id),
      }),
    );
  });

  return [...fragEls, ...headEls, ...els];
}
