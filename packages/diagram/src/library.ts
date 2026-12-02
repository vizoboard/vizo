/**
 * Built-in shapes for Excalidraw's Library panel: basic shapes Excalidraw lacks and UML notation.
 * Each item is a group of plain elements drawn at the origin; Excalidraw re-ids them on insert.
 */
import { arrow, boundText, round, shape, text, type Arrowhead, type BaseOpts, type El, type Point } from "./elements";

export interface LibraryShape {
  id: string;
  name: string;
  category: "basic" | "uml";
  elements: El[];
}

const FILL = "#ffffff";
const FONT = { fontSize: 16 } as const;

/** Builds one item: `draw` gets id/opts helpers that tag every element with the item's group. */
function item(id: string, name: string, category: LibraryShape["category"], draw: (k: Kit) => El[]): LibraryShape {
  let n = 0;
  const g: BaseOpts = { groupIds: [`lib-${id}`] };
  const kit: Kit = { id: () => `lib-${id}-${n++}`, o: (extra = {}) => ({ ...g, ...extra }) };
  return { id: `vizo-${id}`, name, category, elements: draw(kit) };
}
interface Kit {
  id: () => string;
  o: (extra?: BaseOpts) => BaseOpts;
}

/** Closed polyline; Excalidraw fills a line whose last point equals its first. */
function poly(k: Kit, pts: Point[], extra: BaseOpts & { curved?: boolean } = {}) {
  return arrow(k.id(), [...pts, pts[0]], { ...k.o(extra), kind: "line", curved: extra.curved });
}
function line(k: Kit, pts: Point[], extra: BaseOpts & { curved?: boolean } = {}) {
  return arrow(k.id(), pts, { ...k.o(extra), kind: "line", curved: extra.curved });
}
/** Rectangle with a label; `align: "left"` gives the top-left list layout used by UML compartments. */
function box(k: Kit, x: number, y: number, w: number, h: number, label: string, extra: BaseOpts & { align?: "left" } = {}) {
  const r = shape("rectangle", k.id(), x, y, w, h, k.o({ rounded: false, backgroundColor: FILL, ...extra }));
  const t = boundText(r, label, extra.align ? { ...FONT, textAlign: "left", verticalAlign: "top" } : FONT);
  if (extra.align) {
    t.x = round(r.x + 5);
    t.y = round(r.y + 5);
  }
  return [r, t];
}
function regular(n: number, cx: number, cy: number, rx: number, ry: number, start = -Math.PI / 2, inner?: number): Point[] {
  const pts: Point[] = [];
  const count = inner ? n * 2 : n;
  for (let i = 0; i < count; i++) {
    const a = start + (i * 2 * Math.PI) / count;
    const f = inner && i % 2 ? inner : 1;
    pts.push([round(cx + Math.cos(a) * rx * f), round(cy + Math.sin(a) * ry * f)]);
  }
  return pts;
}
function relation(id: string, name: string, o: { start?: Arrowhead; end?: Arrowhead; dashed?: boolean }) {
  return item(id, name, "uml", (k) => [
    arrow(k.id(), [[0, 0], [160, 0]], {
      ...k.o({ strokeStyle: o.dashed ? "dashed" : "solid" }),
      startArrowhead: o.start ?? null,
      endArrowhead: o.end ?? null,
    }),
  ]);
}

export function libraryShapes(): LibraryShape[] {
  return [
    // ------------------------------------------------------------ basic
    item("triangle", "Triangle", "basic", (k) => [poly(k, [[60, 0], [120, 100], [0, 100]])]),
    item("parallelogram", "Parallelogram (input/output)", "basic", (k) => [poly(k, [[30, 0], [160, 0], [130, 80], [0, 80]])]),
    item("trapezoid", "Trapezoid", "basic", (k) => [poly(k, [[30, 0], [130, 0], [160, 80], [0, 80]])]),
    item("hexagon", "Hexagon", "basic", (k) => [poly(k, [[30, 0], [130, 0], [160, 45], [130, 90], [30, 90], [0, 45]])]),
    item("star", "Star", "basic", (k) => [poly(k, regular(5, 60, 60, 60, 60, -Math.PI / 2, 0.45))]),
    item("block-arrow", "Block arrow", "basic", (k) => [poly(k, [[0, 25], [100, 25], [100, 0], [160, 50], [100, 100], [100, 75], [0, 75]])]),
    item("cylinder", "Cylinder (database)", "basic", (k) => [
      shape("ellipse", k.id(), 0, 0, 120, 30, k.o()),
      line(k, [[0, 15], [0, 125]]),
      line(k, [[120, 15], [120, 125]]),
      line(k, [[0, 125], [20, 135], [60, 140], [100, 135], [120, 125]], { curved: true }),
    ]),
    item("document", "Document", "basic", (k) => [
      line(k, [[0, 90], [0, 0], [140, 0], [140, 90]]),
      line(k, [[140, 90], [105, 78], [70, 90], [35, 102], [0, 90]], { curved: true }),
    ]),
    item("cloud", "Cloud", "basic", (k) => {
      // Seven rounded scallops: a shallow valley point, then three points along each bump.
      const pts: Point[] = [];
      const n = 7;
      const step = (2 * Math.PI) / n;
      for (let i = 0; i < n; i++)
        for (const [t, r] of [[0, 0.86], [0.25, 0.99], [0.5, 1.04], [0.75, 0.99]] as const) {
          const a = -Math.PI / 2 + (i + t) * step;
          pts.push([round(90 + Math.cos(a) * 90 * r), round(60 + Math.sin(a) * 60 * r)]);
        }
      return [poly(k, pts, { curved: true })];
    }),
    item("speech", "Speech bubble", "basic", (k) => [poly(k, [[0, 0], [160, 0], [160, 80], [60, 80], [30, 110], [35, 80], [0, 80]])]),

    // ------------------------------------------------------------ UML structure
    item("class", "Class", "uml", (k) => [
      ...box(k, 0, 0, 200, 40, "ClassName"),
      ...box(k, 0, 40, 200, 60, "- field: Type", { align: "left" }),
      ...box(k, 0, 100, 200, 60, "+ method(): Type", { align: "left" }),
    ]),
    item("interface", "Interface", "uml", (k) => [
      ...box(k, 0, 0, 200, 56, "«interface»\nName"),
      ...box(k, 0, 56, 200, 60, "+ method(): Type", { align: "left" }),
    ]),
    item("enum", "Enumeration", "uml", (k) => [
      ...box(k, 0, 0, 200, 56, "«enumeration»\nName"),
      ...box(k, 0, 56, 200, 70, "VALUE_A\nVALUE_B", { align: "left" }),
    ]),
    item("package", "Package", "uml", (k) => [
      shape("rectangle", k.id(), 0, 0, 70, 20, k.o({ rounded: false, backgroundColor: FILL })),
      ...box(k, 0, 20, 200, 110, "package"),
    ]),
    item("component", "Component", "uml", (k) => [
      ...box(k, 0, 0, 200, 90, "«component»\nName"),
      shape("rectangle", k.id(), 168, 10, 20, 24, k.o({ rounded: false, backgroundColor: FILL, strokeWidth: 1 })),
      shape("rectangle", k.id(), 162, 14, 12, 6, k.o({ rounded: false, backgroundColor: FILL, strokeWidth: 1 })),
      shape("rectangle", k.id(), 162, 24, 12, 6, k.o({ rounded: false, backgroundColor: FILL, strokeWidth: 1 })),
    ]),
    item("node", "Node (deployment)", "uml", (k) => [
      poly(k, [[0, 20], [20, 0], [200, 0], [180, 20]], { backgroundColor: FILL }),
      poly(k, [[180, 20], [200, 0], [200, 100], [180, 120]], { backgroundColor: FILL }),
      ...box(k, 0, 20, 180, 100, "«device»\nNode"),
    ]),
    item("note", "Note", "uml", (k) => [
      poly(k, [[0, 0], [140, 0], [160, 20], [160, 90], [0, 90]], { backgroundColor: "#fff9db" }),
      line(k, [[140, 0], [140, 20], [160, 20]], { strokeWidth: 1 }),
      text(k.id(), 12, 12, "Note", { ...k.o(), ...FONT }),
    ]),

    // ------------------------------------------------------------ UML behaviour
    item("actor", "Actor", "uml", (k) => [
      shape("ellipse", k.id(), 15, 0, 30, 30, k.o()),
      line(k, [[30, 30], [30, 75]]),
      line(k, [[5, 45], [55, 45]]),
      line(k, [[5, 110], [30, 75], [55, 110]]),
      text(k.id(), 8, 116, "Actor", { ...k.o(), ...FONT }),
    ]),
    item("use-case", "Use case", "uml", (k) => {
      const e = shape("ellipse", k.id(), 0, 0, 180, 80, k.o({ backgroundColor: FILL }));
      return [e, boundText(e, "Use case", FONT)];
    }),
    item("lifeline", "Lifeline", "uml", (k) => [
      ...box(k, 0, 0, 140, 44, "obj: Class"),
      line(k, [[70, 44], [70, 260]], { strokeStyle: "dashed", strokeWidth: 1 }),
    ]),
    item("state", "State / activity", "uml", (k) => {
      const r = shape("rectangle", k.id(), 0, 0, 160, 60, k.o({ backgroundColor: FILL }));
      return [r, boundText(r, "State", FONT)];
    }),
    item("initial", "Initial state", "uml", (k) => [shape("ellipse", k.id(), 0, 0, 30, 30, k.o({ backgroundColor: "#1e1e1e" }))]),
    item("final", "Final state", "uml", (k) => [
      shape("ellipse", k.id(), 0, 0, 36, 36, k.o()),
      shape("ellipse", k.id(), 7, 7, 22, 22, k.o({ backgroundColor: "#1e1e1e" })),
    ]),
    item("decision", "Decision / merge", "uml", (k) => [shape("diamond", k.id(), 0, 0, 50, 50, k.o({ backgroundColor: FILL, rounded: false }))]),
    item("fork", "Fork / join bar", "uml", (k) => [
      shape("rectangle", k.id(), 0, 0, 160, 8, k.o({ rounded: false, backgroundColor: "#1e1e1e", roughness: 0 })),
    ]),

    // ------------------------------------------------------------ UML relationships
    relation("association", "Association", { end: "arrow" }),
    relation("inheritance", "Inheritance (generalization)", { end: "triangle_outline" }),
    relation("realization", "Realization (implements)", { end: "triangle_outline", dashed: true }),
    relation("dependency", "Dependency", { end: "arrow", dashed: true }),
    relation("aggregation", "Aggregation", { start: "diamond_outline" }),
    relation("composition", "Composition", { start: "diamond" }),
  ];
}

/** Library items in Excalidraw's v2 format (`initialData.libraryItems` / `updateLibrary`). */
export function libraryItems(created = 0) {
  return libraryShapes().map((s) => ({ id: s.id, status: "published" as const, name: s.name, created, elements: s.elements }));
}
