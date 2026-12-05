import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bytesToDataURL, LAYOUT_VERSION, MIN_LAYOUT_VERSION, renderDiagram, type DiagramSpec } from "@vizo/diagram";
import type { BoardRoom } from "../src/room";
import { mayJoin } from "../src/auth";

const BASE = "http://localhost";
const fetchApp = (path: string, init?: RequestInit) => (exports as any).default.fetch(new Request(BASE + path, init)) as Promise<Response>;

async function login(name: string): Promise<string> {
  const r = await fetchApp(`/auth/dev-login?name=${name}`, { redirect: "manual" });
  expect(r.status).toBe(302);
  return r.headers.get("Set-Cookie")!.split(";")[0];
}
const json = (cookie: string, body?: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { Cookie: cookie, "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function mcp(token: string, name: string, args: unknown, extraHeaders: Record<string, string> = {}) {
  const r = await fetchApp("/mcp", {
    method: "POST",
    headers: {
      ...extraHeaders,
      Authorization: `Bearer ${token}`,
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  if (!text.includes("result")) console.log("MCP RAW", r.status, text.slice(0, 400));
  const payload = text.includes("data: ") ? text.split("data: ")[1] : text;
  return { status: r.status, body: JSON.parse(payload) };
}

describe("boards & access control", () => {
  it("owner, share links and anonymous access", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    const board = await (await fetchApp("/api/boards", json(alice, { title: "T" }))).json<any>();

    expect((await fetchApp(`/api/boards/${board.id}`, { headers: { Cookie: alice } })).status).toBe(200);
    expect((await fetchApp(`/api/boards/${board.id}`)).status).toBe(401);
    expect((await fetchApp(`/api/boards/${board.id}`, { headers: { Cookie: bob } })).status).toBe(404);

    const share = await (await fetchApp(`/api/boards/${board.id}/shares`, json(alice, { role: "viewer" }))).json<any>();
    const viaLink = await fetchApp(`/api/boards/${board.id}?share=${share.token}`);
    expect((await viaLink.json<any>()).role).toBe("viewer");
    // viewer link cannot rename or manage shares
    expect((await fetchApp(`/api/boards/${board.id}?share=${share.token}`, { method: "PATCH", body: '{"title":"x"}' })).status).toBe(403);
    expect((await fetchApp(`/api/boards/${board.id}/shares?share=${share.token}`)).status).toBe(403);

    await fetchApp(`/api/boards/${board.id}/shares/${share.token}`, json(alice, undefined, "DELETE"));
    expect((await fetchApp(`/api/boards/${board.id}?share=${share.token}`)).status).toBe(401);
  });
});

describe("BoardRoom reconciliation", () => {
  it("accepts higher versions and tie-breaks on lower nonce", async () => {
    const stub = env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName("reconcile-test"));
    await runInDurableObject(stub, async (room: BoardRoom) => {
      const el = (version: number, versionNonce: number, x: number) => ({ id: "e1", type: "rectangle", version, versionNonce, x, y: 0, width: 1, height: 1, isDeleted: false, index: "a0" });
      const r = room as any;
      expect(r.reconcile([el(2, 50, 1)])).toHaveLength(1);
      expect(r.reconcile([el(1, 1, 2)])).toHaveLength(0); // older
      expect(r.reconcile([el(2, 60, 3)])).toHaveLength(0); // same version, higher nonce
      expect(r.reconcile([el(2, 10, 4)])).toHaveLength(1); // same version, lower nonce wins
      expect(room.getElements()[0].x).toBe(4);
      // server writes always win
      const [w] = room.applyServerElements([el(1, 0, 9)], { id: "u", name: "agent", kind: "agent" });
      expect(w.version).toBe(3);
    });
  });
});

describe("large boards", () => {
  it("snapshots a board whose JSON is over D1's 2 MB row limit, and restores it", async () => {
    const alice = await login("dave");
    const board = await (await fetchApp("/api/boards", json(alice, { title: "Big" }))).json<any>();
    const stub = env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName(board.id));
    const N = 5000;
    let rawBytes = 0;
    await runInDurableObject(stub, async (room: BoardRoom) => {
      const r = room as any;
      r.setBoardId(board.id);
      const els = Array.from({ length: N }, (_, i) => ({
        id: `el${i}`, type: "text", version: 1, versionNonce: i, x: i * 3, y: i * 7, width: 200, height: 25, isDeleted: false,
        text: `Element number ${i} with some label text ${(i * 7919) % 104729}`, strokeColor: "#1e1e1e", backgroundColor: "transparent",
        fillStyle: "solid", strokeWidth: 2, roughness: 1, opacity: 100, angle: 0, seed: i * 31, groupIds: [], frameId: null, boundElements: null, locked: false,
      }));
      room.applyServerElements(els as any, { id: "u", name: "dave", kind: "human" });
      rawBytes = JSON.stringify(room.getElements(false)).length;
      await room.alarm();
    });
    expect(rawBytes).toBeGreaterThan(2_000_000);
    const row = await env.DB.prepare("SELECT id, elements_json, length(elements_gz) AS gz, element_count FROM board_snapshots WHERE board_id = ?")
      .bind(board.id)
      .first<any>();
    expect(row).toMatchObject({ elements_json: "", element_count: N });
    expect(row.gz).toBeLessThan(rawBytes / 4);

    // wipe the board, then restore the snapshot
    await runInDurableObject(stub, async (room: BoardRoom) => {
      room.applyServerElements(room.getElements(false).map((e) => ({ ...e, isDeleted: true })), { id: "u", name: "dave", kind: "human" });
      expect(room.getElements(false)).toHaveLength(0);
    });
    expect((await fetchApp(`/api/boards/${board.id}/snapshots/${row.id}/restore`, json(alice, {}))).status).toBe(200);
    await runInDurableObject(stub, async (room: BoardRoom) => {
      const live = room.getElements(false);
      expect(live).toHaveLength(N);
      expect(live.find((e) => e.id === "el42")?.text).toBe("Element number 42 with some label text " + ((42 * 7919) % 104729));
    });
  });

  it("moves images stored the old way (DO SQLite, chunked) to R2 when they're first needed", async () => {
    const alice = await login("olga");
    const board = await (await fetchApp("/api/boards", json(alice, { title: "Legacy" }))).json<any>();
    const stub = env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName(board.id));
    // A real PNG header padded to > 2 MB of base64, so it was stored across several file_chunks rows.
    const bytes = new Uint8Array(1_900_000);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0, 0, 0, 0, 0x80]);
    const big = bytesToDataURL(bytes, "image/png");
    await runInDurableObject(stub, async (_room: BoardRoom, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO meta (key, value) VALUES ('boardId', ?)", board.id);
      sql.exec("INSERT INTO files (id, mime, data_url, created) VALUES ('big', 'image/png', '', 1)");
      for (let i = 0, seq = 0; i < big.length; i += 1_000_000, seq++) sql.exec("INSERT INTO file_chunks (id, seq, data) VALUES ('big', ?, ?)", seq, big.slice(i, i + 1_000_000));
      sql.exec("INSERT INTO files (id, mime, data_url, created) VALUES ('junk', 'text/plain', 'data:text/plain;base64,aGk=', 2)");
    });
    const res = await fetchApp(`/api/boards/${board.id}/files/big`, { headers: { Cookie: alice } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    await runInDurableObject(stub, async (room: BoardRoom, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT count(*) AS n FROM files").one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM file_chunks").one().n).toBe(0);
      expect(await room.imageSizes(["big", "junk"])).toEqual([{ id: "big", mimeType: "image/png", width: 256, height: 128 }]);
    });
    expect(await env.FILES.head(`boards/${board.id}/junk`)).toBeNull(); // not an image: dropped
  });
});

describe("images in R2", () => {
  const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const pngBytes = (w: number, h: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);
  const put = (cookie: string | null, boardId: string, id: string, body: BodyInit, type = "image/png", extra: Record<string, string> = {}) =>
    fetchApp(`/api/boards/${boardId}/files/${id}`, { method: "PUT", body, headers: { ...(cookie ? { Cookie: cookie } : {}), "Content-Type": type, ...extra } });
  const get = (cookie: string | null, boardId: string, id: string, extra: Record<string, string> = {}) =>
    fetchApp(`/api/boards/${boardId}/files/${id}`, { headers: { ...(cookie ? { Cookie: cookie } : {}), ...extra } });

  it("editors upload, everyone with access downloads, and the first upload of an id wins", async () => {
    const alice = await login("pat");
    const board = await (await fetchApp("/api/boards", json(alice, { title: "Files" }))).json<any>();
    expect((await put(alice, board.id, "f1", pngBytes(30, 20))).status).toBe(200);
    expect((await put(alice, board.id, "f1", pngBytes(99, 99))).status).toBe(200); // ignored
    const r = await get(alice, board.id, "f1");
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(pngBytes(30, 20));
    await runInDurableObject(env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName(board.id)), async (room: BoardRoom) => {
      expect(await room.imageSizes(["f1"])).toEqual([{ id: "f1", mimeType: "image/png", width: 30, height: 20 }]);
    });

    expect((await put(alice, board.id, "f2", "hello", "text/plain")).status).toBe(400);
    expect((await put(alice, board.id, "f3", new Uint8Array(20_000_001))).status).toBe(413);
    expect((await put(alice, board.id, "x.y", pngBytes(1, 1))).status).toBe(400);
    expect((await put(alice, board.id, "ico", new Uint8Array([0, 0, 1, 0]), "image/x-icon")).status).toBe(200); // Excalidraw allows these, unmeasured
    expect((await get(alice, board.id, "nope")).status).toBe(404);

    // vizo-mcp uploads with its API token (no cookie), then places the image by fileId.
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    expect((await put(null, board.id, "tok1", pngBytes(40, 10), "image/png", { Authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await put(null, board.id, "tok2", pngBytes(1, 1), "image/png", { Authorization: "Bearer vz_wrong" })).status).toBe(401);
    const placed = (await mcp(token, "add_image", { boardId: board.id, fileId: "tok1", width: 80 })).body.result;
    expect(JSON.parse(placed.content[0].text)).toMatchObject({ fileId: "tok1", natural: { width: 40, height: 10 }, width: 80, height: 20 });
    const unknown = (await mcp(token, "add_image", { boardId: board.id, fileId: "nope" })).body.result;
    expect(unknown.content[0].text).toContain("not on this board");

    // Strangers get nothing; a view link can read but not write.
    const mallory = await login("mallory");
    expect((await get(mallory, board.id, "f1")).status).toBe(404);
    expect((await put(mallory, board.id, "m1", pngBytes(1, 1))).status).toBe(404);
    const link = await (await fetchApp(`/api/boards/${board.id}/shares`, json(alice, { role: "viewer" }))).json<any>();
    expect((await get(null, board.id, "f1", { "X-Share-Token": link.token })).status).toBe(200);
    expect((await put(null, board.id, "v1", pngBytes(1, 1), "image/png", { "X-Share-Token": link.token })).status).toBe(403);
  });

  it("sweeps images nothing has referenced for a week, and deletes them all with the board", async () => {
    const alice = await login("quinn");
    const board = await (await fetchApp("/api/boards", json(alice, { title: "Sweep" }))).json<any>();
    for (const id of ["used", "gone", "snap", "fresh"]) expect((await put(alice, board.id, id, pngBytes(2, 2))).status).toBe(200);
    const stub = env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName(board.id));
    const img = (id: string, fileId: string, isDeleted = false) => ({ id, type: "image", fileId, x: 0, y: 0, width: 2, height: 2, version: 1, versionNonce: 1, isDeleted });
    const actor = { id: "u", name: "quinn", kind: "human" as const };
    await runInDurableObject(stub, async (room: BoardRoom, state) => {
      // "snap" is only in a stored snapshot; "gone" is referenced by nothing.
      room.applyServerElements([img("e1", "snap")] as any, actor);
      await room.alarm();
      room.applyServerElements([img("e1", "snap", true), img("e2", "used")] as any, actor);
      state.storage.sql.exec("DELETE FROM elements WHERE id = 'e1'"); // as if its tombstone expired
      const old = Date.now() - 8 * 24 * 3600 * 1000;
      state.storage.sql.exec("UPDATE file_meta SET last_ref = ? WHERE id != 'fresh'", old);
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'filesSwept'");
      await room.alarm();
      const left = state.storage.sql.exec<{ id: string }>("SELECT id FROM file_meta ORDER BY id").toArray().map((r) => r.id);
      expect(left).toEqual(["fresh", "snap", "used"]);
    });
    expect(await env.FILES.head(`boards/${board.id}/gone`)).toBeNull();
    expect(await env.FILES.head(`boards/${board.id}/used`)).not.toBeNull();

    expect((await fetchApp(`/api/boards/${board.id}`, { method: "DELETE", headers: { Cookie: alice } })).status).toBe(200);
    expect((await env.FILES.list({ prefix: `boards/${board.id}/` })).objects).toHaveLength(0);
  });
});

describe("BoardRoom keep-alive", () => {
  it("auto-responds to the client's exact ping string", async () => {
    const stub = env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName("ping-test"));
    await runInDurableObject(stub, async (_room: BoardRoom, state) => {
      const pair = state.getWebSocketAutoResponse();
      expect(pair?.request).toBe(JSON.stringify({ type: "ping" }));
      expect(pair?.response).toBe(JSON.stringify({ type: "pong" }));
    });
  });
});

describe("MCP", () => {
  it("rejects unknown bearer tokens", async () => {
    const r = await mcp("vz_nope", "list_boards", {});
    expect(r.status).toBe(401);
  });

  it("leaves diagram layout to vizo-mcp: direct clients get no draw_diagram", async () => {
    const alice = await login("carol");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const created = JSON.parse((await mcp(token, "create_board", { title: "MCP test" })).body.result.content[0].text);
    const spec = { kind: "flowchart", nodes: [{ id: "a", label: "A" }], edges: [] };

    expect(JSON.stringify((await mcp(token, "draw_diagram", { boardId: created.boardId, spec })).body)).toMatch(/not found/i);
    // The proxy lists it but handles it itself; reaching the server means an outdated proxy.
    const viaProxy = (await mcp(token, "draw_diagram", { boardId: created.boardId, spec }, { "X-Vizo-Proxy": String(LAYOUT_VERSION) })).body.result;
    expect(viaProxy.isError).toBe(true);
    expect(viaProxy.content[0].text).toContain("vizo-mcp does it on your machine");

    const summary = JSON.parse((await mcp(token, "get_board", { boardId: created.url })).body.result.content[0].text);
    expect(summary.diagrams).toHaveLength(0);

    // another user's token cannot touch the board
    const dave = await login("dave");
    const { token: t2 } = await (await fetchApp("/api/tokens", json(dave, { name: "t" }))).json<any>();
    const denied = await mcp(t2, "get_board", { boardId: created.boardId });
    expect(denied.body.result.isError).toBe(true);
  });
});

describe("proxy-side layout (put_diagram_elements)", () => {
  const spec: DiagramSpec = {
    kind: "flowchart",
    title: "Local",
    nodes: [
      { id: "a", label: "Start", shape: "terminal" },
      { id: "b", label: "Work" },
    ],
    edges: [{ from: "a", to: "b" }],
  } as DiagramSpec;
  const proxy = { "X-Vizo-Proxy": String(LAYOUT_VERSION) };
  const result = (r: Awaited<ReturnType<typeof mcp>>) => r.body.result;

  it("is hidden from direct HTTP clients", async () => {
    const alice = await login("erin");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const r = await mcp(token, "put_diagram_elements", {});
    expect(JSON.stringify(r.body)).toMatch(/not found/i);
  });

  it("stores locally rendered diagrams and refuses a mismatched layout version", async () => {
    const alice = await login("frank");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const { boardId } = JSON.parse(result(await mcp(token, "create_board", { title: "Proxy" })).content[0].text);
    const local = await renderDiagram(spec, { diagramId: "d-local01" });
    const put = (over: Record<string, unknown>) =>
      mcp(token, "put_diagram_elements", { boardId, mode: "draw", layoutVersion: LAYOUT_VERSION, diagramId: "d-local01", spec, elements: local.elements, ...over }, proxy);

    const bad = result(await put({ spec: { kind: "flowchart", nodes: [{ id: "a", label: "A" }], edges: [{ from: "a", to: "zz" }] } }));
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("unknown node 'zz'");

    const stale = result(await put({ layoutVersion: MIN_LAYOUT_VERSION - 1 }));
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain("Layout version mismatch");
    expect(stale.content[0].text).toContain("out of date");
    const newer = result(await put({ layoutVersion: LAYOUT_VERSION + 1 }));
    expect(newer.content[0].text).toContain("newer than this server");

    const foreign = result(await put({ elements: [{ ...local.elements[0], id: "other.n.a" }, ...local.elements.slice(1)] }));
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0].text).toContain("must start with 'd-local01.'");

    let summary = JSON.parse(result(await mcp(token, "get_board", { boardId })).content[0].text);
    expect(summary.diagrams).toHaveLength(0); // nothing drawn by refused calls

    const ok = result(await put({}));
    expect(ok.isError).toBeFalsy();
    const drawn = JSON.parse(ok.content[0].text);
    expect(drawn.diagramId).toBe("d-local01");
    expect(result(await put({})).content[0].text).toContain("already exists");

    summary = JSON.parse(result(await mcp(token, "get_board", { boardId })).content[0].text);
    expect(summary.diagrams).toHaveLength(1);
    expect(summary.diagrams[0].bounds.x).toBe(drawn.bounds.x);

    const smaller = { ...spec, nodes: spec.kind === "flowchart" ? spec.nodes.slice(0, 1) : [], edges: [] } as DiagramSpec;
    const re = await renderDiagram(smaller, { diagramId: "d-local01" });
    const upd = JSON.parse(result(await put({ mode: "update", spec: smaller, elements: re.elements })).content[0].text);
    expect(upd.removed).toBeGreaterThan(0);
    const spec2 = JSON.parse(result(await mcp(token, "get_diagram", { boardId, diagramId: "d-local01" })).content[0].text).spec;
    expect(spec2.nodes).toHaveLength(1);
  });
});

describe("proxy-side export (get_board_scene)", () => {
  it("is hidden from direct HTTP clients and returns the raw scene to the proxy", async () => {
    const alice = await login("grace");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const result = (r: Awaited<ReturnType<typeof mcp>>) => r.body.result;
    const { boardId } = JSON.parse(result(await mcp(token, "create_board", { title: "Scene" })).content[0].text);
    const spec = { kind: "flowchart", title: "S", nodes: [{ id: "a", label: "A" }], edges: [] } as DiagramSpec;
    const diagramId = "d-scene01";
    const local = await renderDiagram(spec, { diagramId });
    const put = { boardId, mode: "draw", layoutVersion: LAYOUT_VERSION, diagramId, spec, elements: local.elements };
    expect(result(await mcp(token, "put_diagram_elements", put, { "X-Vizo-Proxy": String(LAYOUT_VERSION) })).isError).toBeFalsy();

    expect(JSON.stringify((await mcp(token, "get_board_scene", { boardId })).body)).toMatch(/not found/i);

    const r = result(await mcp(token, "get_board_scene", { boardId }, { "X-Vizo-Proxy": String(LAYOUT_VERSION) }));
    expect(r.isError).toBeFalsy();
    const scene = JSON.parse(r.content[0].text);
    expect(scene.title).toBe("Scene");
    expect(scene.files).toEqual([]);
    expect(scene.diagrams).toEqual([{ id: diagramId, frameElementId: `${diagramId}.frame` }]);
    expect(scene.elements.some((e: any) => e.id === `${diagramId}.frame` && e.type === "frame")).toBe(true);
  });
});

describe("images", () => {
  const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  /** A PNG header claiming 200×100: enough for the server, which only sniffs the type and size. */
  const png = bytesToDataURL(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be32(200), ...be32(100), 8, 6, 0, 0, 0]), "image/png");
  const result = (r: Awaited<ReturnType<typeof mcp>>) => r.body.result;
  const proxy = { "X-Vizo-Proxy": String(LAYOUT_VERSION) };

  it("add_image uploads and places an image, and diagram nodes can show it", async () => {
    const alice = await login("heidi");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const { boardId } = JSON.parse(result(await mcp(token, "create_board", { title: "Pics" })).content[0].text);

    const placed = result(await mcp(token, "add_image", { boardId, dataURL: png, x: 10, y: 20, width: 100 }));
    expect(placed.isError).toBeFalsy();
    const img = JSON.parse(placed.content[0].text);
    expect(img).toMatchObject({ mimeType: "image/png", natural: { width: 200, height: 100 }, x: 10, y: 20, width: 100, height: 50 });
    expect(img.fileId).toMatch(/^[A-Za-z0-9]{40}$/); // random: the Worker doesn't spend CPU hashing

    const again = JSON.parse(result(await mcp(token, "add_image", { boardId, dataURL: png, place: false })).content[0].text);
    expect(again).toMatchObject({ mimeType: "image/png", width: 200, height: 100 });

    const summary = JSON.parse(result(await mcp(token, "get_board", { boardId })).content[0].text);
    expect(summary.items).toEqual([{ id: img.id, type: "image", fileId: img.fileId, x: 10, y: 20, w: 100, h: 50 }]);

    // Older proxies get the images inline; current ones get references and download them with their token.
    const inline = JSON.parse(result(await mcp(token, "get_board_scene", { boardId }, proxy)).content[0].text);
    expect(inline.files).toEqual([{ id: img.fileId, mimeType: "image/png", dataURL: png }]);
    const refs = JSON.parse(result(await mcp(token, "get_board_scene", { boardId, fileRefs: true }, proxy)).content[0].text);
    expect(refs.files).toEqual([{ id: img.fileId, mimeType: "image/png" }]);
    const dl = await fetchApp(`/api/boards/${boardId}/files/${img.fileId}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(dl.status).toBe(200);
    expect(bytesToDataURL(new Uint8Array(await dl.arrayBuffer()), "image/png")).toBe(png);
    expect((await fetchApp(`/api/boards/${boardId}/files/${img.fileId}`, { headers: { Authorization: "Bearer vz_wrong" } })).status).toBe(401);

    const big = result(await mcp(token, "add_image", { boardId, dataURL: `data:image/png;base64,${"A".repeat(1_500_000)}` }));
    expect(big.isError).toBe(true);
  });

  it("refuses things that aren't images", async () => {
    const alice = await login("ivan");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const { boardId } = JSON.parse(result(await mcp(token, "create_board", { title: "Bad" })).content[0].text);
    const text = async (args: object) => (await mcp(token, "add_image", { boardId, ...args })).body.result;
    expect((await text({})).content[0].text).toContain("exactly one of url, dataURL or fileId");
    expect((await text({ dataURL: "hello" })).content[0].text).toContain("dataURL must look like");
    expect((await text({ dataURL: "data:image/png;base64,aGVsbG8=" })).content[0].text).toContain("Not a supported image");
    expect((await text({ url: "ftp://x/y.png" })).content[0].text).toContain("http(s)");
  });

  it("gives the proxy image sizes and checks the images in locally rendered diagrams", async () => {
    const alice = await login("judy");
    const { token } = await (await fetchApp("/api/tokens", json(alice, { name: "t" }))).json<any>();
    const { boardId } = JSON.parse(result(await mcp(token, "create_board", { title: "Local pics" })).content[0].text);
    const { fileId } = JSON.parse(result(await mcp(token, "add_image", { boardId, dataURL: png, place: false })).content[0].text);

    expect(JSON.stringify((await mcp(token, "get_image_sizes", { boardId, fileIds: [fileId] })).body)).toMatch(/not found/i);
    const sizes = JSON.parse(result(await mcp(token, "get_image_sizes", { boardId, fileIds: [fileId, "nope"] }, proxy)).content[0].text);
    expect(sizes).toEqual([{ id: fileId, mimeType: "image/png", width: 200, height: 100 }]);

    const spec = { kind: "flowchart", nodes: [{ id: "a", label: "A", image: fileId }], edges: [] } as DiagramSpec;
    const local = await renderDiagram(spec, { diagramId: "d-pics01", images: { [fileId]: sizes[0] } });
    const foreign = local.elements.map((e) => (e.type === "image" ? { ...e, fileId: "nope" } : e));
    const bad = (await mcp(token, "put_diagram_elements", { boardId, mode: "draw", layoutVersion: LAYOUT_VERSION, diagramId: "d-pics01", spec, elements: foreign }, proxy)).body.result;
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Images not on this board: nope");
    const ok = (await mcp(token, "put_diagram_elements", { boardId, mode: "draw", layoutVersion: LAYOUT_VERSION, diagramId: "d-pics01", spec, elements: local.elements }, proxy)).body.result;
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toHaveLength(1);

    // Older proxies still draw, with a note saying what of the spec they left out, if anything.
    const put = async (layoutVersion: number, diagramId: string, node: Record<string, unknown>) => {
      const old = await renderDiagram({ kind: "flowchart", nodes: [{ id: "a", label: "A" }], edges: [] } as DiagramSpec, { diagramId });
      const spec = { kind: "flowchart", nodes: [{ id: "a", label: "A", ...node }], edges: [] };
      return (await mcp(token, "put_diagram_elements", { boardId, mode: "draw", layoutVersion, diagramId, spec, elements: old.elements }, proxy)).body.result;
    };
    const v1 = await put(1, "d-old001", { image: fileId });
    expect(v1.isError).toBeFalsy();
    expect(v1.content[1].text).toContain("node images were not drawn");
    const v2 = await put(2, "d-old002", { image: fileId, imagePlacement: "beside" });
    expect(v2.content[1].text).toContain('imagePlacement "beside" were drawn inside their nodes');
    expect((await put(2, "d-old003", {})).content).toHaveLength(1);
  });
});

describe("closed testing", () => {
  it("lets only testers create accounts when SIGNUPS is invite", () => {
    const env = { SIGNUPS: "invite", TESTER_EMAILS: " Ann@Example.com, bob@example.com " };
    expect(mayJoin(env, "ann@example.com")).toBe(true);
    expect(mayJoin(env, "BOB@example.com")).toBe(true);
    expect(mayJoin(env, "eve@example.com")).toBe(false);
    expect(mayJoin({ SIGNUPS: "invite" }, "ann@example.com")).toBe(false);
    expect(mayJoin({ SIGNUPS: "open" }, "eve@example.com")).toBe(true);
    expect(mayJoin({}, "eve@example.com")).toBe(true);
  });
});

describe("account deletion", () => {
  it("deletes owned boards, tokens and sessions but leaves other people's boards", async () => {
    const carol = await login("carol");
    const dave = await login("dave");
    const me = await (await fetchApp("/api/me", { headers: { Cookie: carol } })).json<any>();
    const own = await Promise.all(
      Array.from({ length: 12 }, (_, i) => fetchApp("/api/boards", json(carol, { title: `C${i}` })).then((r) => r.json<any>())),
    );
    const theirs = await (await fetchApp("/api/boards", json(dave, { title: "D" }))).json<any>();
    await env.DB.prepare("INSERT INTO board_members (board_id, user_id, role, created_at) VALUES (?, ?, 'editor', 0)").bind(theirs.id, me.id).run();
    await fetchApp("/api/tokens", json(carol, { name: "t" }));

    expect((await fetchApp("/api/me", json(carol, { confirm: "nope" }, "DELETE"))).status).toBe(400);
    let r = await (await fetchApp("/api/me", json(carol, { confirm: me.email.toUpperCase() }, "DELETE"))).json<any>();
    expect(r.done).toBe(false); // 12 boards: two requests
    r = await fetchApp("/api/me", json(carol, { confirm: me.email }, "DELETE"));
    expect((await r.json()).done).toBe(true);
    expect(r.headers.get("Set-Cookie")).toContain("vizo_session=;");

    expect((await fetchApp("/api/me", { headers: { Cookie: carol } })).status).toBe(401);
    for (const t of ["boards", "sessions", "api_tokens", "board_members"]) {
      const col = t === "boards" ? "owner_id" : "user_id";
      const n = await env.DB.prepare(`SELECT count(*) AS n FROM ${t} WHERE ${col} = ?`).bind(me.id).first<{ n: number }>();
      expect(n!.n, t).toBe(0);
    }
    expect(await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(me.id).first()).toBeNull();
    expect((await fetchApp(`/api/boards/${own[0].id}`, { headers: { Cookie: dave } })).status).toBe(404);
    expect((await fetchApp(`/api/boards/${theirs.id}`, { headers: { Cookie: dave } })).status).toBe(200);
  });

  it("lists no agents for a new user", async () => {
    const erin = await login("erin");
    expect(await (await fetchApp("/api/agents", { headers: { Cookie: erin } })).json()).toEqual([]);
  });
});

describe("export and import", () => {
  it("reads a board's live elements and replaces them with an imported scene", async () => {
    const fay = await login("fay");
    const src = await (await fetchApp("/api/boards", json(fay, { title: "Src" }))).json<any>();
    const els = [
      { id: "r1", type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 3, versionNonce: 1, index: "a0" },
      { id: "t1", type: "text", x: 0, y: 20, width: 10, height: 10, version: 1, versionNonce: 1, index: "a1", text: "hi" },
      { id: "gone", type: "rectangle", x: 0, y: 0, width: 1, height: 1, version: 1, versionNonce: 1, isDeleted: true },
    ];
    const put = await fetchApp(`/api/boards/${src.id}/elements`, { ...json(fay, els, "PUT") });
    expect(await put.json()).toEqual({ ok: true, count: 2 });
    const back = await (await fetchApp(`/api/boards/${src.id}/elements`, { headers: { Cookie: fay } })).json<any[]>();
    expect(back.map((e) => e.id).sort()).toEqual(["r1", "t1"]);
    expect(back.find((e) => e.id === "t1").text).toBe("hi");

    expect((await fetchApp(`/api/boards/${src.id}/elements`, json(fay, { not: "an array" }, "PUT"))).status).toBe(400);
    expect((await fetchApp(`/api/boards/${src.id}/elements`)).status).toBe(401);
  });
});

describe("billing", () => {
  afterEach(() => vi.restoreAllMocks());
  const me = async (cookie: string) => (await fetchApp("/api/me", { headers: { Cookie: cookie } })).json<any>();
  const billing = async (cookie: string) => (await fetchApp("/api/billing", { headers: { Cookie: cookie } })).json<any>();
  const endTrial = (userId: string) => env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(Date.now() - 1000, userId).run();

  /** Answers the Worker's calls to api.stripe.com; records them. */
  function mockStripe(routes: Record<string, (body: URLSearchParams, url: URL) => unknown>) {
    const calls: { method: string; path: string; body: URLSearchParams; url: URL }[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.host !== "api.stripe.com") return real(input, init);
      const body = new URLSearchParams(req.method === "GET" ? url.search : await req.text());
      calls.push({ method: req.method, path: url.pathname, body, url });
      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) return Response.json({ error: { message: "unmocked" } }, { status: 500 });
      return Response.json(handler(body, url));
    });
    return calls;
  }

  async function signed(event: unknown, secret = "whsec_test") {
    const body = JSON.stringify(event);
    const t = Math.floor(Date.now() / 1000);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${hex}`, "Content-Type": "application/json" }, body };
  }

  it("new accounts start a 14-day trial", async () => {
    const s = await billing(await login("trial1"));
    expect(s.status).toBe("trial");
    expect(s.trialEndsAt).toBeGreaterThan(Date.now() + 13 * 86_400_000);
  });

  it("a lapsed owner's boards are view-only for everyone, but can be viewed, exported and deleted", async () => {
    const owner = await login("lapsed1");
    const guest = await login("lapsed2");
    const { id: ownerId } = await me(owner);
    const board = await (await fetchApp("/api/boards", json(owner, { title: "Mine" }))).json<any>();
    const link = await (await fetchApp(`/api/boards/${board.id}/shares`, json(owner, { role: "editor" }))).json<any>();
    const { token } = await (await fetchApp("/api/tokens", json(owner, { name: "t" }))).json<any>();
    await endTrial(ownerId);

    expect((await billing(owner)).status).toBe("lapsed");
    const info = await (await fetchApp(`/api/boards/${board.id}`, { headers: { Cookie: owner } })).json<any>();
    expect(info).toMatchObject({ role: "owner", locked: true });
    const rename = await fetchApp(`/api/boards/${board.id}`, json(owner, { title: "x" }, "PATCH"));
    expect(rename.status).toBe(402);
    expect((await rename.json<any>()).error).toMatch(/Subscribe in Settings/);
    const viaLink = await fetchApp(`/api/boards/${board.id}?share=${link.token}`, { method: "PATCH", headers: { Cookie: guest }, body: '{"title":"x"}' });
    expect(viaLink.status).toBe(402);
    expect((await viaLink.json<any>()).error).toMatch(/owner's Vizo subscription has ended/);
    expect((await fetchApp("/api/boards", json(owner, { title: "New" }))).status).toBe(402);
    expect((await mcp(token, "create_board", { title: "x" })).body.result.isError).toBe(true);
    const draw = await mcp(token, "add_shapes", { boardId: board.id, shapes: [{ type: "rectangle", x: 0, y: 0, width: 10, height: 10 }] });
    expect(JSON.stringify(draw.body)).toMatch(/read-only/);

    expect((await fetchApp(`/api/boards/${board.id}/elements`, { headers: { Cookie: owner } })).status).toBe(200);
    expect((await fetchApp(`/api/boards/${board.id}/shares/${link.token}`, json(owner, undefined, "DELETE"))).status).toBe(200);
    expect((await fetchApp(`/api/boards/${board.id}`, json(owner, undefined, "DELETE"))).status).toBe(200);
  });

  it("comped accounts are never locked", async () => {
    const c = await login("comped1");
    const { id } = await me(c);
    await env.DB.prepare("UPDATE users SET comped = 1, trial_ends_at = 0 WHERE id = ?").bind(id).run();
    expect((await billing(c)).status).toBe("free");
    expect((await fetchApp("/api/boards", json(c, { title: "B" }))).status).toBe(201);
  });

  it("checkout creates the customer once and carries the trial's remaining days over", async () => {
    const c = await login("buyer1");
    const { id } = await me(c);
    const calls = mockStripe({
      "POST /v1/customers": () => ({ id: "cus_buyer1" }),
      "GET /v1/prices": () => ({ data: [{ id: "price_year" }] }),
      "POST /v1/checkout/sessions": () => ({ url: "https://checkout.stripe.com/c/pay/cs_test_1" }),
    });
    const r = await fetchApp("/api/billing/checkout", json(c, { interval: "year" }));
    expect(r.status).toBe(200);
    expect((await r.json<any>()).url).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    const session = calls.find((x) => x.path === "/v1/checkout/sessions")!.body;
    expect(session.get("customer")).toBe("cus_buyer1");
    expect(session.get("mode")).toBe("subscription");
    expect(session.get("line_items[0][price]")).toBe("price_year");
    expect(session.has("payment_method_types[0]")).toBe(false);
    expect(Number(session.get("subscription_data[trial_end]"))).toBeGreaterThan(Date.now() / 1000 + 13 * 86400);
    expect(calls.find((x) => x.path === "/v1/prices")!.body.get("lookup_keys[0]")).toBe("vizo_yearly");
    const row = await env.DB.prepare("SELECT stripe_customer_id FROM users WHERE id = ?").bind(id).first<any>();
    expect(row.stripe_customer_id).toBe("cus_buyer1");

    await fetchApp("/api/billing/checkout", json(c, { interval: "month" }));
    expect(calls.filter((x) => x.path === "/v1/customers")).toHaveLength(1);
    expect((await fetchApp("/api/billing/checkout", json(c, { interval: "week" }))).status).toBe(400);
  });

  it("webhooks are verified, then the customer's subscription is re-read from Stripe", async () => {
    const c = await login("sub1");
    const { id } = await me(c);
    await env.DB.prepare("UPDATE users SET stripe_customer_id = 'cus_sub1', trial_ends_at = 0 WHERE id = ?").bind(id).run();
    const board = await (await fetchApp("/api/boards", json(c, { title: "B" }))).json<any>();
    expect(board.error).toBeTruthy(); // lapsed: can't create

    const end = Math.floor(Date.now() / 1000) + 30 * 86400;
    let subs: any[] = [
      { id: "sub_old", status: "canceled", created: 1, ended_at: 100, items: { data: [{ current_period_end: 100, price: { recurring: { interval: "month" } } }] } },
      { id: "sub_new", status: "active", created: 2, cancel_at_period_end: false, items: { data: [{ current_period_end: end, price: { recurring: { interval: "year" } } }] } },
    ];
    const calls = mockStripe({ "GET /v1/subscriptions": () => ({ data: subs }) });
    const event = { id: "evt_1", type: "customer.subscription.updated", data: { object: { id: "sub_old", customer: "cus_sub1" } } };

    expect((await fetchApp("/api/billing/webhook", { ...(await signed(event)), body: JSON.stringify({ ...event, id: "evt_x" }) })).status).toBe(400);
    expect((await fetchApp("/api/billing/webhook", await signed(event, "whsec_wrong"))).status).toBe(400);
    expect(calls).toHaveLength(0);

    expect((await fetchApp("/api/billing/webhook", await signed(event))).status).toBe(200);
    expect(calls[0].body.get("customer")).toBe("cus_sub1");
    // the live subscription wins over the newer event about the canceled one
    expect(await billing(c)).toMatchObject({ status: "active", interval: "year", periodEnd: end * 1000, cancelAt: null });
    expect((await fetchApp("/api/boards", json(c, { title: "B" }))).status).toBe(201);

    subs = [{ ...subs[1], status: "canceled", ended_at: Math.floor(Date.now() / 1000) }];
    await fetchApp("/api/billing/webhook", await signed({ ...event, type: "customer.subscription.deleted" }));
    expect((await billing(c)).status).toBe("lapsed");

    // events for unknown customers and unhandled types are acknowledged without calling Stripe
    const before = calls.length;
    expect((await fetchApp("/api/billing/webhook", await signed({ ...event, data: { object: { customer: "cus_other" } } }))).status).toBe(200);
    expect((await fetchApp("/api/billing/webhook", await signed({ ...event, type: "invoice.created" }))).status).toBe(200);
    expect(calls.length).toBe(before);
  });

  it("deleting the account cancels a live subscription", async () => {
    const c = await login("leaver1");
    const { id, email } = await me(c);
    await env.DB.prepare("UPDATE users SET stripe_customer_id = 'cus_l', sub_id = 'sub_l', sub_status = 'active' WHERE id = ?").bind(id).run();
    const calls = mockStripe({ "DELETE /v1/subscriptions/sub_l": () => ({ id: "sub_l", status: "canceled" }) });
    const r = await fetchApp("/api/me", json(c, { confirm: email }, "DELETE"));
    expect(await r.json<any>()).toEqual({ done: true });
    expect(calls.map((x) => `${x.method} ${x.path}`)).toEqual(["DELETE /v1/subscriptions/sub_l"]);
  });
});
