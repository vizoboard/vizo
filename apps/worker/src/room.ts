/**
 * BoardRoom — one Durable Object per board.
 * Holds the authoritative Excalidraw scene in DO SQLite, fans out updates over
 * hibernatable WebSockets, and exposes RPC methods used by the MCP tools.
 */
import { DurableObject } from "cloudflare:workers";
import { dataURLToBytes, elementBounds, generateNKeysBetween, type Bounds, type El } from "@vizo/diagram";
import type { Role } from "./db";
import { gunzipJson, gzipJson } from "./gzip";
import { deleteBoardImages, deleteImages, fileKey, ImageError, putImage, type FileMeta } from "./files";

export interface Actor {
  id: string; // user id or "anon:<x>"
  name: string;
  avatarUrl?: string | null;
  kind: "human" | "agent";
}

interface Attachment {
  clientId: string;
  actor: Actor;
  role: Role;
  color: { background: string; stroke: string };
  selectedElementIds: string[];
}

export interface DiagramRow {
  id: string;
  kind: string;
  title: string | null;
  spec: unknown;
  frameElementId: string;
  elementIds: string[];
  updatedAt: number;
}

const COLORS = ["#e03131", "#1971c2", "#2f9e44", "#f08c00", "#6741d9", "#0c8599", "#c2255c", "#66a80f"];
const SNAPSHOT_DELAY_MS = 10_000;
const MAX_SNAPSHOTS = 50;
/** Unreferenced images are deleted after this long (see sweepFiles). */
const FILE_GRACE_MS = 7 * 24 * 3600 * 1000;
const SWEEP_EVERY_MS = 24 * 3600 * 1000;
/** D1 rows are capped at 2 MB; a compressed snapshot larger than this is skipped. */
const MAX_SNAPSHOT_BYTES = 1_900_000;


type ClientMsg =
  | { type: "update"; elements: El[] }
  | { type: "presence"; pointer?: { x: number; y: number; tool?: string }; button?: string; selectedElementIds?: Record<string, true> | string[] }
  | { type: "files"; files: Record<string, { id: string; mimeType: string; dataURL: string; created: number }> }
  | { type: "ping" };

export class BoardRoom extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alive pings are answered by the runtime without waking the object, so idle
    // open boards cost no duration or request charges. The request string must match the
    // client's JSON.stringify({ type: "ping" }) byte for byte.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS elements (
        id TEXT PRIMARY KEY, version INTEGER NOT NULL, version_nonce INTEGER NOT NULL,
        idx TEXT, is_deleted INTEGER NOT NULL, updated INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS diagrams (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, spec TEXT NOT NULL,
        frame_element_id TEXT NOT NULL, element_ids TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS file_meta (
        id TEXT PRIMARY KEY, mime TEXT NOT NULL, width REAL, height REAL, bytes INTEGER NOT NULL,
        created INTEGER NOT NULL, last_ref INTEGER NOT NULL);
      -- Before R2, image data URLs lived here (large ones split across file_chunks); migrateFiles empties them.
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data_url TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS file_chunks (id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, seq));
    `);
  }

  // ------------------------------------------------------------------ meta
  private get boardId(): string | null {
    const r = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'boardId'").toArray()[0];
    return r?.value ?? null;
  }
  private setBoardId(id: string) {
    if (!this.boardId) this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('boardId', ?)", id);
  }
  private markDirty(actor: string) {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('dirtyBy', ?)", actor);
  }

  // ------------------------------------------------------------------ images
  /** Record an image stored in R2 and tell watchers it can be fetched. Returns false if it was already indexed. */
  indexFile(boardId: string, f: FileMeta): boolean {
    this.setBoardId(boardId); // a board only agents have touched may not know its id yet
    if (this.sql.exec("SELECT 1 FROM file_meta WHERE id = ?", f.id).toArray().length) return false;
    this.sql.exec(
      "INSERT INTO file_meta (id, mime, width, height, bytes, created, last_ref) VALUES (?, ?, ?, ?, ?, ?, ?)",
      f.id, f.mimeType, f.width, f.height, f.bytes, f.created, f.created,
    );
    this.broadcast({ type: "file", id: f.id });
    return true;
  }

  /** Which of `ids` this board has. */
  async hasFiles(ids: string[]): Promise<string[]> {
    await this.migrateFiles();
    return [...new Set(ids)].filter((id) => this.sql.exec("SELECT 1 FROM file_meta WHERE id = ?", id).toArray().length);
  }

  /** Id and type of stored images (unknown ids left out), for clients that download them from the files route. */
  async fileTypes(ids: string[]): Promise<{ id: string; mimeType: string }[]> {
    await this.migrateFiles();
    return [...new Set(ids)].flatMap((id) =>
      this.sql.exec<{ mime: string }>("SELECT mime FROM file_meta WHERE id = ?", id).toArray().map((f) => ({ id, mimeType: f.mime })),
    );
  }

  /** Natural size of stored images, for laying out diagram nodes that show them. Unknown or unmeasured ids are left out. */
  async imageSizes(ids: string[]): Promise<{ id: string; mimeType: string; width: number; height: number }[]> {
    await this.migrateFiles();
    return [...new Set(ids)].flatMap((id) =>
      this.sql
        .exec<{ id: string; mime: string; width: number | null; height: number | null }>("SELECT id, mime, width, height FROM file_meta WHERE id = ?", id)
        .toArray()
        .flatMap((f) => (f.width && f.height ? [{ id: f.id, mimeType: f.mime, width: f.width, height: f.height }] : [])),
    );
  }

  /**
   * Move images stored the old way (data URLs in DO SQLite) to R2, one at a time so memory stays
   * bounded. Runs when someone opens the board and before any image lookup. Returns how many moved.
   */
  async migrateFiles(): Promise<number> {
    const boardId = this.boardId;
    if (!boardId) return 0;
    let moved = 0;
    for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM files").toArray()) {
      const row = this.sql.exec<{ mime: string; data_url: string; created: number }>("SELECT mime, data_url, created FROM files WHERE id = ?", id).toArray()[0];
      if (!row) continue; // a concurrent call moved it
      const dataURL =
        row.data_url ||
        this.sql
          .exec<{ data: string }>("SELECT data FROM file_chunks WHERE id = ? ORDER BY seq", id)
          .toArray()
          .map((c) => c.data)
          .join("");
      try {
        const meta = await putImage(this.env, boardId, id, dataURLToBytes(dataURL), row.mime);
        this.indexFile(boardId, { ...meta, created: row.created });
      } catch (e) {
        // Not an image we can keep (or not decodable): drop it rather than retry forever.
        if (!(e instanceof ImageError)) throw e;
        console.warn(`board ${boardId}: dropping stored file ${id}: ${e.message}`);
      }
      this.sql.exec("DELETE FROM files WHERE id = ?", id);
      this.sql.exec("DELETE FROM file_chunks WHERE id = ?", id);
      moved++;
    }
    return moved;
  }

  /**
   * Delete images nothing has referenced for FILE_GRACE_MS: not a live element, not a deleted one
   * (kept 30 days, so undo still finds its image) and not a stored snapshot. At most once a day.
   */
  private async sweepFiles(boardId: string, now: number) {
    const last = Number(this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'filesSwept'").toArray()[0]?.value ?? 0);
    if (now - last < SWEEP_EVERY_MS) return;
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('filesSwept', ?)", String(now));
    const used = new Set(this.getElements(true).flatMap((e) => (e.type === "image" && e.fileId ? [e.fileId as string] : [])));
    for (const id of used) this.sql.exec("UPDATE file_meta SET last_ref = ? WHERE id = ?", now, id);
    let stale = this.sql
      .exec<{ id: string }>("SELECT id FROM file_meta WHERE last_ref < ?", now - FILE_GRACE_MS)
      .toArray()
      .map((r) => r.id);
    if (!stale.length) return;
    const snaps = await this.env.DB.prepare("SELECT elements_json, elements_gz FROM board_snapshots WHERE board_id = ?")
      .bind(boardId)
      .all<{ elements_json: string; elements_gz: ArrayBuffer | number[] | null }>();
    for (const s of snaps.results) {
      const els: El[] = s.elements_gz ? await gunzipJson<El[]>(s.elements_gz) : JSON.parse(s.elements_json || "[]");
      for (const e of els) if (e.type === "image" && e.fileId) used.add(e.fileId as string);
    }
    stale = stale.filter((id) => !used.has(id));
    for (const id of used) this.sql.exec("UPDATE file_meta SET last_ref = ? WHERE id = ?", now, id);
    if (!stale.length) return;
    await deleteImages(this.env, stale.map((id) => fileKey(boardId, id)));
    for (const id of stale) this.sql.exec("DELETE FROM file_meta WHERE id = ?", id);
  }

  // ------------------------------------------------------------------ scene storage
  getElements(includeDeleted = true): El[] {
    const q = includeDeleted ? "SELECT json FROM elements ORDER BY idx" : "SELECT json FROM elements WHERE is_deleted = 0 ORDER BY idx";
    return this.sql.exec<{ json: string }>(q).toArray().map((r) => JSON.parse(r.json));
  }

  private getElement(id: string): El | null {
    const r = this.sql.exec<{ json: string }>("SELECT json FROM elements WHERE id = ?", id).toArray()[0];
    return r ? JSON.parse(r.json) : null;
  }

  private maxIndex(): string | null {
    const r = this.sql.exec<{ idx: string | null }>("SELECT max(idx) AS idx FROM elements").toArray()[0];
    return r?.idx ?? null;
  }

  private store(e: El) {
    this.sql.exec(
      "INSERT OR REPLACE INTO elements (id, version, version_nonce, idx, is_deleted, updated, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      e.id,
      e.version,
      e.versionNonce,
      e.index ?? null,
      e.isDeleted ? 1 : 0,
      Date.now(),
      JSON.stringify(e),
    );
  }

  /** Client-authored update: Excalidraw reconciliation (higher version wins; tie → lower nonce). */
  private reconcile(incoming: El[]): El[] {
    const accepted: El[] = [];
    for (const e of incoming) {
      if (!e || typeof e.id !== "string" || typeof e.version !== "number") continue;
      const cur = this.sql
        .exec<{ version: number; version_nonce: number }>("SELECT version, version_nonce FROM elements WHERE id = ?", e.id)
        .toArray()[0];
      if (!cur || e.version > cur.version || (e.version === cur.version && e.versionNonce < cur.version_nonce)) {
        this.store(e);
        accepted.push(e);
      }
    }
    return accepted;
  }

  /**
   * Server-authored write (MCP tools): always wins by bumping version above the stored one,
   * assigns fractional indices to new elements (appended on top).
   */
  applyServerElements(elements: El[], actor: Actor, focus?: { label: string; selectIds?: string[] }): El[] {
    const fresh = elements.filter((e) => !this.getElement(e.id) && !e.index);
    let keys: string[] = [];
    if (fresh.length) {
      try {
        keys = generateNKeysBetween(this.maxIndex(), null, fresh.length);
      } catch {
        keys = generateNKeysBetween(null, null, fresh.length).map((k) => `${this.maxIndex() ?? ""}${k}`);
      }
    }
    let k = 0;
    const out: El[] = [];
    for (const e of elements) {
      const cur = this.getElement(e.id);
      const next: El = { ...e, updated: Date.now(), versionNonce: Math.floor(Math.random() * 2 ** 31) };
      if (cur) {
        next.version = Math.max(cur.version, e.version ?? 0) + 1;
        next.index = e.index ?? cur.index ?? null;
      } else if (!e.index) {
        next.index = keys[k++];
      }
      this.store(next);
      out.push(next);
    }
    this.markDirty(actor.name);
    this.broadcast({ type: "update", elements: out, actor: { name: actor.name, kind: actor.kind } });
    if (focus) {
      const b = elementBounds(out.filter((e) => !e.isDeleted));
      if (b) this.agentPresence(actor, focus.selectIds ?? [], b, focus.label);
    }
    this.scheduleSnapshot();
    return out;
  }

  /** Mark elements (and their bound text) deleted. */
  deleteElements(ids: string[], actor: Actor): string[] {
    const set = new Set(ids);
    for (const id of ids) {
      const e = this.getElement(id);
      for (const b of e?.boundElements ?? []) if (b.type === "text") set.add(b.id);
    }
    const toDelete: El[] = [];
    for (const id of set) {
      const e = this.getElement(id);
      if (e && !e.isDeleted) toDelete.push({ ...e, isDeleted: true });
    }
    if (toDelete.length) this.applyServerElements(toDelete, actor);
    return toDelete.map((e) => e.id);
  }

  // ------------------------------------------------------------------ diagrams
  putDiagram(d: Omit<DiagramRow, "updatedAt">) {
    this.sql.exec(
      "INSERT OR REPLACE INTO diagrams (id, kind, title, spec, frame_element_id, element_ids, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      d.id,
      d.kind,
      d.title,
      JSON.stringify(d.spec),
      d.frameElementId,
      JSON.stringify(d.elementIds),
      Date.now(),
    );
  }

  getDiagram(id: string): DiagramRow | null {
    const r = this.sql.exec<any>("SELECT * FROM diagrams WHERE id = ?", id).toArray()[0];
    return r ? this.rowToDiagram(r) : null;
  }

  listDiagrams(): DiagramRow[] {
    return this.sql.exec<any>("SELECT * FROM diagrams ORDER BY updated_at").toArray().map((r) => this.rowToDiagram(r));
  }

  deleteDiagram(id: string, actor: Actor): boolean {
    const d = this.getDiagram(id);
    if (!d) return false;
    this.deleteElements(d.elementIds, actor);
    this.sql.exec("DELETE FROM diagrams WHERE id = ?", id);
    return true;
  }

  private rowToDiagram(r: any): DiagramRow {
    return {
      id: r.id,
      kind: r.kind,
      title: r.title,
      spec: JSON.parse(r.spec),
      frameElementId: r.frame_element_id,
      elementIds: JSON.parse(r.element_ids),
      updatedAt: r.updated_at,
    };
  }

  // ------------------------------------------------------------------ presence
  getSelections(): { actor: Actor; role: Role; selectedElementIds: string[] }[] {
    return this.ctx
      .getWebSockets()
      .map((ws) => ws.deserializeAttachment() as Attachment | null)
      .filter((a): a is Attachment => !!a)
      .map((a) => ({ actor: a.actor, role: a.role, selectedElementIds: a.selectedElementIds }));
  }

  connectedCount(): number {
    return this.ctx.getWebSockets().length;
  }

  /** Tell connected clients the board was renamed. */
  renamed(title: string) {
    this.broadcast({ type: "title", title });
  }

  /** Show the agent as a collaborator cursor with a selection highlight; optionally ask clients to scroll. */
  agentPresence(actor: Actor, selectIds: string[], bounds?: Bounds, label?: string) {
    const clientId = `agent:${actor.id}`;
    const pointer = bounds ? { x: (bounds.minX + bounds.maxX) / 2, y: bounds.minY - 10, tool: "pointer" } : undefined;
    this.broadcast({
      type: "presence",
      clientId,
      username: `${actor.name} (AI)`,
      avatarUrl: actor.avatarUrl ?? null,
      color: { background: "#e5dbff", stroke: "#7048e8" },
      isAgent: true,
      pointer,
      selectedElementIds: Object.fromEntries(selectIds.map((id) => [id, true])),
    });
    if (bounds && label) this.broadcast({ type: "focus", bounds, label, actor: actor.name });
  }

  // ------------------------------------------------------------------ websockets
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const boardId = request.headers.get("X-Vizo-Board")!;
    const actor = JSON.parse(request.headers.get("X-Vizo-Actor")!) as Actor;
    const role = request.headers.get("X-Vizo-Role") as Role;
    this.setBoardId(boardId);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const clientId = crypto.randomUUID();
    const n = this.ctx.getWebSockets().length;
    const stroke = COLORS[n % COLORS.length];
    const att: Attachment = { clientId, actor, role, color: { background: `${stroke}33`, stroke }, selectedElementIds: [] };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(att);

    const collaborators = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== server)
      .map((ws) => ws.deserializeAttachment() as Attachment)
      .filter(Boolean)
      .map((a) => ({ clientId: a.clientId, username: a.actor.name, avatarUrl: a.actor.avatarUrl, color: a.color }));
    server.send(
      JSON.stringify({
        type: "init",
        clientId,
        role,
        elements: this.getElements(true),
        collaborators,
      }),
    );
    // Images are fetched over HTTP (/api/boards/:id/files/:fileId); move any stored the old way to R2.
    if (this.sql.exec("SELECT 1 FROM files LIMIT 1").toArray().length) this.ctx.waitUntil(this.migrateFiles());
    this.broadcast({ type: "join", clientId, username: actor.name, avatarUrl: actor.avatarUrl, color: att.color }, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const att = ws.deserializeAttachment() as Attachment;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    switch (msg.type) {
      case "ping":
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      case "update": {
        if (att.role === "viewer") {
          ws.send(JSON.stringify({ type: "error", message: "read-only" }));
          return;
        }
        if (!Array.isArray(msg.elements)) return;
        const accepted = this.reconcile(msg.elements);
        if (accepted.length) {
          this.broadcast({ type: "update", elements: accepted, actor: { name: att.actor.name, kind: "human" } }, ws);
          this.markDirty(att.actor.name);
          this.scheduleSnapshot();
        }
        return;
      }
      case "presence": {
        const sel = Array.isArray(msg.selectedElementIds)
          ? msg.selectedElementIds
          : Object.keys(msg.selectedElementIds ?? {});
        if (sel.join() !== att.selectedElementIds.join()) {
          att.selectedElementIds = sel.slice(0, 500);
          ws.serializeAttachment(att);
        }
        this.broadcast(
          {
            type: "presence",
            clientId: att.clientId,
            username: att.actor.name,
            avatarUrl: att.actor.avatarUrl,
            color: att.color,
            pointer: msg.pointer,
            button: msg.button,
            selectedElementIds: Object.fromEntries(sel.map((id) => [id, true])),
          },
          ws,
        );
        return;
      }
      case "files": {
        // Browsers from before R2 send images here; current ones PUT them to the files route.
        const boardId = this.boardId;
        if (att.role === "viewer" || !boardId) return;
        for (const f of Object.values(msg.files ?? {})) {
          if (!f?.id || typeof f.id !== "string" || typeof f.dataURL !== "string") continue;
          try {
            this.indexFile(boardId, await putImage(this.env, boardId, f.id, dataURLToBytes(f.dataURL), f.mimeType));
          } catch (e) {
            ws.send(JSON.stringify({ type: "error", message: e instanceof ImageError ? e.message : "Couldn't store the image." }));
          }
        }
        return;
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (att) this.broadcast({ type: "leave", clientId: att.clientId }, ws);
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {}
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws, 1011);
  }

  private broadcast(msg: unknown, except?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(data);
      } catch {}
    }
  }

  // ------------------------------------------------------------------ snapshots
  private scheduleSnapshot() {
    this.ctx.storage.getAlarm().then((t) => {
      if (t == null) this.ctx.storage.setAlarm(Date.now() + SNAPSHOT_DELAY_MS);
    });
  }

  async alarm() {
    const boardId = this.boardId;
    const dirty = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'dirtyBy'").toArray()[0];
    if (!boardId || !dirty) return;
    this.sql.exec("DELETE FROM meta WHERE key = 'dirtyBy'");
    const live = this.getElements(false);
    const t = Date.now();
    const gz = await gzipJson(live);
    const stmts = [this.env.DB.prepare("UPDATE boards SET updated_at = ? WHERE id = ?").bind(t, boardId)];
    if (gz.byteLength <= MAX_SNAPSHOT_BYTES) {
      stmts.push(
        this.env.DB.prepare(
          "INSERT INTO board_snapshots (board_id, elements_json, elements_gz, element_count, actor, created_at) VALUES (?, '', ?, ?, ?, ?)",
        ).bind(boardId, gz, live.length, dirty.value, t),
        this.env.DB.prepare(
          "DELETE FROM board_snapshots WHERE board_id = ?1 AND id NOT IN (SELECT id FROM board_snapshots WHERE board_id = ?1 ORDER BY created_at DESC LIMIT ?2)",
        ).bind(boardId, MAX_SNAPSHOTS),
      );
    } else {
      console.warn(`board ${boardId}: snapshot skipped, ${live.length} elements compress to ${gz.byteLength} bytes`);
    }
    try {
      await this.env.DB.batch(stmts);
    } catch (e) {
      // Keep the board marked dirty so the alarm's automatic retry (or the next edit) snapshots it.
      this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('dirtyBy', ?)", dirty.value);
      throw e;
    }
    // Drop tombstones older than 30 days.
    this.sql.exec("DELETE FROM elements WHERE is_deleted = 1 AND updated < ?", t - 30 * 24 * 3600 * 1000);
    await this.sweepFiles(boardId, t);
  }

  /** Restore a snapshot: elements absent from it are deleted, present ones overwritten. */
  restore(elements: El[], actor: Actor) {
    const keep = new Set(elements.map((e) => e.id));
    const del = this.getElements(false)
      .filter((e) => !keep.has(e.id))
      .map((e) => ({ ...e, isDeleted: true }));
    this.applyServerElements([...elements.map((e) => ({ ...e, isDeleted: false })), ...del], actor);
  }

  /** Live elements as a JSON array, joined from the stored JSON without parsing it (for "Download all"). */
  sceneJson(): string {
    const rows = this.sql.exec<{ json: string }>("SELECT json FROM elements WHERE is_deleted = 0 ORDER BY idx").toArray();
    return `[${rows.map((r) => r.json).join(",")}]`;
  }

  /**
   * Replaces the scene with the elements of an imported .excalidraw file (a JSON array). Parsed
   * here rather than in the Worker, whose CPU budget is much smaller. Returns how many were kept.
   */
  importScene(json: string, actor: Actor): number {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) throw new Error("expected an array of elements");
    const elements = parsed.filter(
      (e): e is El => !!e && typeof e === "object" && typeof e.id === "string" && typeof e.type === "string" && !e.isDeleted,
    );
    this.restore(
      elements.map((e) => ({ ...e, version: typeof e.version === "number" ? e.version : 1 })),
      actor,
    );
    return elements.length;
  }

  /** Called when the board is deleted. */
  async destroy(boardId: string) {
    for (const ws of this.ctx.getWebSockets()) ws.close(4004, "board deleted");
    await deleteBoardImages(this.env, boardId);
    await this.ctx.storage.deleteAll();
  }
}
