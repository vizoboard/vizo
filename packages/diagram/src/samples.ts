import type { DiagramSpec } from "./schema";

export const samples: Record<string, DiagramSpec> = {
  flowchart: {
    kind: "flowchart",
    title: "Login flow",
    nodes: [
      { id: "start", label: "User opens app", shape: "terminal" },
      { id: "session", label: "Has valid session?", shape: "decision" },
      { id: "login", label: "Show Google sign-in" },
      { id: "cb", label: "OAuth callback: exchange code for tokens", shape: "process" },
      { id: "db", label: "Upsert user", shape: "database" },
      { id: "home", label: "Dashboard", shape: "terminal" },
    ],
    edges: [
      { from: "start", to: "session" },
      { from: "session", to: "home", label: "yes" },
      { from: "session", to: "login", label: "no" },
      { from: "login", to: "cb" },
      { from: "cb", to: "db" },
      { from: "db", to: "home" },
    ],
    groups: [{ id: "auth", label: "Auth", children: ["login", "cb", "db"] }],
  },
  component: {
    kind: "component",
    title: "Vizo architecture",
    style: "clean",
    nodes: [
      { id: "browser", label: "Web app", type: "client", tech: "React + Excalidraw" },
      { id: "agent", label: "AI agent", type: "user" },
      { id: "worker", label: "Worker", type: "service", tech: "Hono" },
      { id: "room", label: "BoardRoom", type: "service", tech: "Durable Object" },
      { id: "d1", label: "D1", type: "database" },
      { id: "kv", label: "OAUTH_KV", type: "storage" },
      { id: "google", label: "Google OAuth", type: "external" },
    ],
    edges: [
      { from: "browser", to: "worker", label: "HTTPS / WS" },
      { from: "agent", to: "worker", label: "MCP" },
      { from: "worker", to: "room", label: "RPC" },
      { from: "room", to: "d1", label: "snapshots" },
      { from: "worker", to: "d1" },
      { from: "worker", to: "kv" },
      { from: "worker", to: "google", dashed: true },
    ],
    groups: [
      { id: "cf", label: "Cloudflare", children: ["edge", "data"], color: "orange" },
      { id: "edge", label: "Compute", children: ["worker", "room"], color: "blue" },
      { id: "data", label: "Storage", children: ["d1", "kv"], color: "teal" },
    ],
  },
  class: {
    kind: "class",
    classes: [
      { id: "shape", name: "Shape", stereotype: "abstract", attributes: ["# id: string"], methods: ["+ area(): number"] },
      { id: "rect", name: "Rect", attributes: ["- w: number", "- h: number"], methods: ["+ area(): number"] },
      { id: "circle", name: "Circle", attributes: ["- r: number"] },
      { id: "canvas", name: "Canvas", methods: ["+ add(s: Shape)"] },
      { id: "drawable", name: "Drawable", stereotype: "interface", methods: ["+ draw(): void"] },
    ],
    relations: [
      { from: "rect", to: "shape", type: "inheritance" },
      { from: "circle", to: "shape", type: "inheritance" },
      { from: "shape", to: "drawable", type: "realization" },
      { from: "canvas", to: "shape", type: "aggregation", fromMult: "1", toMult: "0..*", label: "contains" },
    ],
  },
  sequence: {
    kind: "sequence",
    title: "Agent draws a diagram",
    participants: [
      { id: "agent", label: "Agent", type: "actor" },
      { id: "mcp", label: "MCP handler" },
      { id: "room", label: "BoardRoom DO" },
      { id: "web", label: "Browser" },
    ],
    messages: [
      { from: "agent", to: "mcp", label: "draw_diagram(spec)" },
      { from: "mcp", to: "mcp", label: "validate + ELK layout" },
      { from: "mcp", to: "room", label: "applyElements()" },
      { from: "room", to: "web", label: "update {elements}", type: "async" },
      { from: "room", to: "mcp", label: "ok", type: "return" },
      { from: "mcp", to: "agent", label: "{diagramId, url}", type: "return" },
    ],
    notes: [{ over: ["room", "web"], afterMessage: 3, text: "All connected clients reconcile by element version" }],
    fragments: [{ type: "loop", label: "each browser", fromMessage: 3, toMessage: 3 }],
  },
  state: {
    kind: "state",
    states: [
      { id: "i", type: "initial" },
      { id: "idle", label: "Idle" },
      { id: "connecting", label: "Connecting" },
      { id: "live", label: "Live" },
      { id: "f", type: "final" },
    ],
    transitions: [
      { from: "i", to: "idle" },
      { from: "idle", to: "connecting", label: "open()" },
      { from: "connecting", to: "live", label: "init" },
      { from: "live", to: "connecting", label: "socket closed" },
      { from: "live", to: "f", label: "leave" },
    ],
  },
  mindmap: {
    kind: "mindmap",
    root: {
      label: "Vizo",
      children: [
        { label: "Canvas", children: [{ label: "Excalidraw" }, { label: "Presence" }] },
        { label: "Sync", children: [{ label: "Durable Objects" }, { label: "Reconcile by version" }] },
        { label: "Agents", children: [{ label: "MCP tools" }, { label: "OAuth" }, { label: "stdio proxy" }] },
        { label: "Storage", children: [{ label: "D1" }, { label: "Snapshots" }] },
      ],
    },
  },
};
