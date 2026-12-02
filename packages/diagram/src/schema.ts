import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/, "ids may contain letters, digits, _ . : -")
  .describe("Stable identifier, unique within the diagram (e.g. 'auth', 'db1')");
const label = z.string().min(1).max(400);
const MAX_NODES = 300;

export const Direction = z.enum(["TB", "LR", "BT", "RL"]).describe("Layout direction: TB top→bottom (default), LR left→right");
export const Style = z
  .enum(["sketch", "clean"])
  .describe("'sketch' = hand-drawn Excalidraw look (default); 'clean' = straight lines, sans-serif font");
export const Color = z
  .enum(["gray", "red", "pink", "grape", "violet", "indigo", "blue", "cyan", "teal", "green", "lime", "yellow", "orange"])
  .describe("Named fill color");

const common = {
  title: z.string().max(120).optional().describe("Shown as the frame name around the diagram"),
  style: Style.optional(),
};

const Edge = z.object({
  from: id,
  to: id,
  label: z.string().max(120).optional(),
  dashed: z.boolean().optional(),
  bidirectional: z.boolean().optional(),
});

const Group = z.object({
  id,
  label: z.string().max(120).optional(),
  children: z.array(id).describe("Node ids (or nested group ids) inside this group"),
  color: Color.optional(),
});

/** Optional picture on a node: a stored image, inside the node above its label, or beside the node. */
const nodeImage = {
  image: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/, "image must be a fileId")
    .optional()
    .describe("fileId of an image on this board (from add_image, or an image's fileId in get_board). See imagePlacement."),
  imageSize: z.number().min(16).max(800).optional().describe("Longer side of the picture in board units (default 96)"),
  imagePlacement: z
    .enum(["inside", "beside"])
    .optional()
    .describe(
      "inside (default): the node becomes a card, picture above the label. beside: the node keeps its shape and the picture sits next to it " +
        "(right of it in TB/BT layouts, below it in LR/RL), with room made for it in the layout.",
    ),
};

// ---------- flowchart ----------
export const FlowchartNode = z.object({
  id,
  label,
  shape: z
    .enum(["process", "decision", "terminal", "io", "database", "subroutine", "note"])
    .optional()
    .describe("process (default) rectangle; decision diamond; terminal start/end pill; database; note sticky. Nodes with an image inside are always rectangles."),
  color: Color.optional(),
  ...nodeImage,
});
export const FlowchartSpec = z.object({
  kind: z.literal("flowchart"),
  ...common,
  direction: Direction.optional(),
  nodes: z.array(FlowchartNode).min(1).max(MAX_NODES),
  edges: z.array(Edge).max(MAX_NODES * 2).default([]),
  groups: z.array(Group).optional(),
});

// ---------- component / architecture ----------
export const ComponentNode = z.object({
  id,
  label,
  type: z
    .enum(["service", "database", "queue", "cache", "client", "external", "storage", "function", "user", "generic"])
    .optional()
    .describe("Drives the shape and color"),
  tech: z.string().max(60).optional().describe("Technology caption, e.g. 'PostgreSQL', 'React'"),
  description: z.string().max(200).optional(),
  color: Color.optional(),
  ...nodeImage,
});
export const ComponentSpec = z.object({
  kind: z.literal("component"),
  ...common,
  direction: Direction.optional(),
  nodes: z.array(ComponentNode).min(1).max(MAX_NODES),
  edges: z.array(Edge).max(MAX_NODES * 2).default([]),
  groups: z.array(Group).optional().describe("Boundaries such as 'Backend', 'VPC', 'Browser'; may nest"),
});

// ---------- UML class ----------
export const ClassNode = z.object({
  id,
  name: label,
  stereotype: z.string().max(40).optional().describe("e.g. 'interface', 'abstract', 'enum'"),
  attributes: z.array(z.string().max(160)).max(40).optional().describe("e.g. '- id: string'"),
  methods: z.array(z.string().max(160)).max(40).optional().describe("e.g. '+ save(): Promise<void>'"),
  color: Color.optional(),
});
export const ClassRelation = z.object({
  from: id,
  to: id,
  type: z
    .enum(["inheritance", "realization", "association", "aggregation", "composition", "dependency"])
    .optional()
    .describe("inheritance: from extends to; realization: from implements to; aggregation/composition: from owns to"),
  label: z.string().max(80).optional(),
  fromMult: z.string().max(10).optional(),
  toMult: z.string().max(10).optional(),
});
export const ClassSpec = z.object({
  kind: z.literal("class"),
  ...common,
  direction: Direction.optional(),
  classes: z.array(ClassNode).min(1).max(100),
  relations: z.array(ClassRelation).max(300).default([]),
  groups: z.array(Group).optional().describe("Packages / modules"),
});

// ---------- UML sequence ----------
export const SequenceSpec = z.object({
  kind: z.literal("sequence"),
  ...common,
  participants: z
    .array(z.object({ id, label, type: z.enum(["actor", "service", "database", "queue", "external"]).optional() }))
    .min(1)
    .max(20),
  messages: z
    .array(
      z.object({
        from: id,
        to: id,
        label: z.string().max(160).optional(),
        type: z.enum(["sync", "async", "return"]).optional().describe("sync solid arrow (default); async open arrow; return dashed"),
      }),
    )
    .max(200),
  notes: z
    .array(
      z.object({
        over: z.array(id).min(1).max(2).describe("Participant id(s) the note spans"),
        afterMessage: z.number().int().min(-1).describe("Index of the message after which the note appears (-1 = top)"),
        text: label,
      }),
    )
    .optional(),
  fragments: z
    .array(
      z.object({
        type: z.enum(["loop", "alt", "opt", "par", "critical", "break"]),
        label: z.string().max(80).optional().describe("Guard / condition"),
        fromMessage: z.number().int().min(0),
        toMessage: z.number().int().min(0).describe("Inclusive message index"),
      }),
    )
    .optional(),
});

// ---------- state machine ----------
export const StateSpec = z.object({
  kind: z.literal("state"),
  ...common,
  direction: Direction.optional(),
  states: z
    .array(
      z.object({
        id,
        label: z.string().max(200).optional(),
        type: z.enum(["state", "initial", "final", "choice"]).optional(),
        color: Color.optional(),
      }),
    )
    .min(1)
    .max(MAX_NODES),
  transitions: z.array(Edge.omit({ bidirectional: true })).max(MAX_NODES * 2).default([]),
  groups: z.array(Group).optional().describe("Composite states"),
});

// ---------- mind map ----------
export type MindNode = { label: string; color?: z.infer<typeof Color>; children?: MindNode[] };
export const MindNodeSchema: z.ZodType<MindNode> = z.lazy(() =>
  z.object({
    label: z.string().min(1).max(200),
    color: Color.optional(),
    children: z.array(MindNodeSchema).max(40).optional(),
  }),
);
export const MindmapSpec = z.object({
  kind: z.literal("mindmap"),
  ...common,
  layout: z.enum(["both", "right", "radial"]).optional().describe("'both' balances branches left/right (default)"),
  root: MindNodeSchema,
});

export const DiagramSpec = z.discriminatedUnion("kind", [
  FlowchartSpec,
  ComponentSpec,
  ClassSpec,
  SequenceSpec,
  StateSpec,
  MindmapSpec,
]);

export type DiagramSpec = z.infer<typeof DiagramSpec>;
export type DiagramKind = DiagramSpec["kind"];
export type FlowchartSpec = z.infer<typeof FlowchartSpec>;
export type ComponentSpec = z.infer<typeof ComponentSpec>;
export type ClassSpec = z.infer<typeof ClassSpec>;
export type SequenceSpec = z.infer<typeof SequenceSpec>;
export type StateSpec = z.infer<typeof StateSpec>;
export type MindmapSpec = z.infer<typeof MindmapSpec>;
export type GroupSpec = z.infer<typeof Group>;
export type ColorName = z.infer<typeof Color>;

/** fileIds of the images a spec's nodes show. */
export function specImageIds(spec: DiagramSpec): string[] {
  const nodes = spec.kind === "flowchart" || spec.kind === "component" ? spec.nodes : [];
  return [...new Set(nodes.flatMap((n) => (n.image ? [n.image] : [])))];
}

/** Semantic validation beyond the schema: dangling references, duplicate ids. */
export function validateSpec(spec: DiagramSpec): string[] {
  const errors: string[] = [];
  const check = (ids: string[], refs: { from: string; to: string }[], what: string, groups?: GroupSpec[]) => {
    const set = new Set<string>();
    for (const i of ids) {
      if (set.has(i)) errors.push(`duplicate ${what} id '${i}'`);
      set.add(i);
    }
    for (const r of refs) {
      if (!set.has(r.from)) errors.push(`edge references unknown ${what} '${r.from}'`);
      if (!set.has(r.to)) errors.push(`edge references unknown ${what} '${r.to}'`);
    }
    const groupIds = new Set((groups ?? []).map((g) => g.id));
    const parent = new Map<string, string>();
    for (const g of groups ?? []) {
      if (set.has(g.id)) errors.push(`group id '${g.id}' clashes with a node id`);
      for (const c of g.children) {
        if (!set.has(c) && !groupIds.has(c)) errors.push(`group '${g.id}' contains unknown id '${c}'`);
        if (parent.has(c)) errors.push(`'${c}' is in more than one group ('${parent.get(c)}', '${g.id}')`);
        parent.set(c, g.id);
      }
    }
    // cycle check
    for (const g of groupIds) {
      let cur: string | undefined = g;
      const seen = new Set<string>();
      while (cur && parent.has(cur)) {
        if (seen.has(cur)) {
          errors.push(`groups nest cyclically at '${g}'`);
          break;
        }
        seen.add(cur);
        cur = parent.get(cur);
      }
    }
  };
  switch (spec.kind) {
    case "flowchart":
    case "component":
      check(spec.nodes.map((n) => n.id), spec.edges, "node", spec.groups);
      break;
    case "class":
      check(spec.classes.map((c) => c.id), spec.relations, "class", spec.groups);
      break;
    case "state":
      check(spec.states.map((s) => s.id), spec.transitions, "state", spec.groups);
      break;
    case "sequence": {
      check(spec.participants.map((p) => p.id), spec.messages, "participant");
      const ids = new Set(spec.participants.map((p) => p.id));
      for (const n of spec.notes ?? []) for (const o of n.over) if (!ids.has(o)) errors.push(`note over unknown participant '${o}'`);
      for (const f of spec.fragments ?? []) {
        if (f.toMessage < f.fromMessage) errors.push(`fragment '${f.type}' has toMessage < fromMessage`);
        if (f.toMessage >= spec.messages.length) errors.push(`fragment '${f.type}' toMessage ${f.toMessage} out of range`);
      }
      break;
    }
    case "mindmap":
      break;
  }
  return errors;
}
