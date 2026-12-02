/**
 * WebSocket connection to a BoardRoom with auto-reconnect.
 */
export type ServerMsg =
  | { type: "init"; clientId: string; role: "owner" | "editor" | "viewer"; elements: any[]; collaborators: Peer[] }
  | { type: "update"; elements: any[]; actor?: { name: string; kind: "human" | "agent" } }
  | ({ type: "presence" } & Peer)
  | ({ type: "join" } & Peer)
  | { type: "leave"; clientId: string }
  | { type: "file"; id: string }
  | { type: "focus"; bounds: { minX: number; minY: number; maxX: number; maxY: number }; label: string; actor: string }
  | { type: "title"; title: string }
  | { type: "error"; message: string }
  | { type: "pong" };

export interface Peer {
  clientId: string;
  username?: string;
  avatarUrl?: string | null;
  color?: { background: string; stroke: string };
  pointer?: { x: number; y: number; tool?: "pointer" | "laser" };
  button?: "up" | "down";
  selectedElementIds?: Record<string, true>;
  isAgent?: boolean;
}

export type ConnState = "connecting" | "open" | "closed";

export class BoardSocket {
  private ws: WebSocket | null = null;
  private retry = 0;
  private stopped = false;
  private pingTimer: number | undefined;
  private queue: string[] = [];

  constructor(
    private url: string,
    private onMessage: (m: ServerMsg) => void,
    private onState: (s: ConnState, info?: string) => void,
  ) {
    this.connect();
  }

  private connect() {
    this.onState("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.onState("open");
      for (const m of this.queue.splice(0)) ws.send(m);
      this.pingTimer = window.setInterval(() => this.send({ type: "ping" }), 25_000);
    };
    ws.onmessage = (ev) => {
      try {
        this.onMessage(JSON.parse(ev.data));
      } catch (e) {
        console.error("bad message", e);
      }
    };
    ws.onclose = (ev) => {
      clearInterval(this.pingTimer);
      if (this.stopped) return;
      if (ev.code === 4004) {
        this.onState("closed", "This board was deleted.");
        return;
      }
      this.onState("closed");
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      setTimeout(() => !this.stopped && this.connect(), delay);
    };
  }

  send(msg: unknown) {
    const data = JSON.stringify(msg);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else if ((msg as any).type === "update") this.queue.push(data);
  }

  close() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    this.ws?.close();
  }
}

export function wsUrl(boardId: string, share: string | null, name: string | null) {
  const u = new URL(`/api/boards/${boardId}/ws`, location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (share) u.searchParams.set("share", share);
  if (name) u.searchParams.set("name", name);
  return u.toString();
}

export function throttle<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let last = 0;
  let timer: number | undefined;
  let pending: A | null = null;
  return (...a: A) => {
    pending = a;
    const now = Date.now();
    const run = () => {
      last = Date.now();
      timer = undefined;
      const p = pending!;
      pending = null;
      fn(...p);
    };
    if (now - last >= ms) run();
    else if (!timer) timer = window.setTimeout(run, ms - (now - last));
  };
}
