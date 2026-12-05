import { Hono, type Context } from "hono";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { deleteCookie } from "hono/cookie";
import { devLogin, googleCallback, googleLogin, loadUser, logout, SESSION_COOKIE, type AppEnv } from "./auth";
import { createBoard, getBoard, listBoards, newId, now, randomToken, resolveRole, sha256, userForApiToken, type Role } from "./db";
import type { Actor, BoardRoom } from "./room";
import { gunzipJson } from "./gzip";
import { billingOn, billingRow, billingSummary, cancelSubscription, checkoutUrl, handleWebhook, hasAccess, lockedMessage, PRICE_LOOKUP, portalUrl, StripeError, type Interval } from "./billing";
import { FILE_ID, fileKey, ImageError, MAX_IMAGE_BYTES, putImage, tooLarge } from "./files";
import type { El } from "@vizo/diagram";

type Ctx = Context<AppEnv>;

export const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  c.set("user", await loadUser(c));
  await next();
});

const requireUser = (c: Ctx) => {
  const u = c.get("user");
  if (!u) throw new HttpError(401, "Sign in required");
  return u;
};

class HttpError extends Error {
  constructor(
    public status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 502,
    message: string,
  ) {
    super(message);
  }
}
app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  if (err instanceof StripeError) return c.json({ error: "Billing is unavailable right now. Please try again later." }, 502);
  console.error(err);
  return c.json({ error: "Internal error" }, 500);
});

const shareTokenOf = (c: Ctx) => c.req.header("X-Share-Token") ?? c.req.query("share") ?? null;

async function boardAccess(c: Ctx, need: Role) {
  const id = c.req.param("id")!;
  const user = c.get("user");
  const access = await resolveRole(c.env, id, user?.id ?? null, shareTokenOf(c));
  if (!access) throw new HttpError(user ? 404 : 401, "Board not found or access denied");
  const { role, locked } = access;
  const rank = { viewer: 1, editor: 2, owner: 3 };
  if (rank[role] < rank[need]) throw new HttpError(403, `Requires ${need} access`);
  // A locked board is view-only for everyone; its owner can still delete it and manage its links.
  if (locked && need === "editor") throw new HttpError(402, lockedMessage(role));
  return { id, role, user, locked };
}

/** Promise-returning view of BoardRoom's RPC surface (avoids deep RPC type instantiation). */
export type RoomApi = {
  [K in "getElements" | "applyServerElements" | "deleteElements" | "putDiagram" | "getDiagram" | "listDiagrams" | "deleteDiagram" | "getSelections" | "agentPresence" | "renamed" | "indexFile" | "hasFiles" | "imageSizes" | "fileTypes" | "migrateFiles" | "restore" | "sceneJson" | "importScene" | "destroy"]: (
    ...args: Parameters<BoardRoom[K]>
  ) => Promise<Awaited<ReturnType<BoardRoom[K]>>>;
} & { fetch(req: Request): Promise<Response> };

export const roomStub = (env: Env, boardId: string) =>
  env.BOARD_ROOM.get(env.BOARD_ROOM.idFromName(boardId)) as unknown as RoomApi;

// ------------------------------------------------------------------ auth
app.get("/auth/google/login", googleLogin);
app.get("/auth/google/callback", googleCallback);
app.get("/auth/dev-login", devLogin);
app.post("/auth/logout", logout);
app.get("/api/config", (c) => c.json({ devLogin: c.env.DEV_LOGIN === "true", google: !!c.env.GOOGLE_CLIENT_ID }));
app.get("/api/me", (c) => {
  const u = c.get("user");
  return u ? c.json(u) : c.json({ error: "unauthenticated" }, 401);
});

// ------------------------------------------------------------------ boards
app.get("/api/boards", async (c) => {
  const u = requireUser(c);
  return c.json(await listBoards(c.env.DB, u.id));
});

app.post("/api/boards", async (c) => {
  const u = requireUser(c);
  if (!hasAccess(c.env, await billingRow(c.env.DB, u.id))) throw new HttpError(402, lockedMessage("owner"));
  const body = await c.req.json<{ title?: string }>().catch(() => ({}) as { title?: string });
  const b = await createBoard(c.env.DB, u.id, (body.title ?? "").trim().slice(0, 120) || "Untitled board");
  return c.json({ ...b, role: "owner" }, 201);
});

app.get("/api/boards/:id", async (c) => {
  const { id, role, user, locked } = await boardAccess(c, "viewer");
  const b = (await getBoard(c.env.DB, id))!;
  return c.json({ ...b, role, locked, signedIn: !!user });
});

app.patch("/api/boards/:id", async (c) => {
  const { id } = await boardAccess(c, "editor");
  const { title } = await c.req.json<{ title: string }>();
  const t = title?.trim().slice(0, 120);
  if (!t) throw new HttpError(400, "title required");
  await c.env.DB.prepare("UPDATE boards SET title = ?, updated_at = ? WHERE id = ?").bind(t, now(), id).run();
  await roomStub(c.env, id).renamed(t);
  return c.json({ ok: true, title: t });
});

/** Deletes a board for good: its D1 rows, then its Durable Object (scene, history meta) and its images in R2. */
async function deleteBoard(env: Env, id: string) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM board_snapshots WHERE board_id = ?").bind(id),
    env.DB.prepare("DELETE FROM share_links WHERE board_id = ?").bind(id),
    env.DB.prepare("DELETE FROM board_members WHERE board_id = ?").bind(id),
    env.DB.prepare("DELETE FROM boards WHERE id = ?").bind(id),
  ]);
  await roomStub(env, id).destroy(id);
}

app.delete("/api/boards/:id", async (c) => {
  const { id } = await boardAccess(c, "owner");
  await deleteBoard(c.env, id);
  return c.json({ ok: true });
});

app.get("/api/boards/:id/thumbnail", async (c) => {
  const { id } = await boardAccess(c, "viewer");
  const r = await c.env.DB.prepare("SELECT thumbnail_svg FROM boards WHERE id = ?").bind(id).first<{ thumbnail_svg: string | null }>();
  if (!r?.thumbnail_svg) return c.body(null, 404);
  return c.body(r.thumbnail_svg, 200, { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=60", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:" });
});

app.put("/api/boards/:id/thumbnail", async (c) => {
  const { id } = await boardAccess(c, "editor");
  const svg = await c.req.text();
  if (svg.length > 400_000) throw new HttpError(413, "thumbnail too large");
  if (!svg.trimStart().startsWith("<svg")) throw new HttpError(400, "expected SVG");
  await c.env.DB.prepare("UPDATE boards SET thumbnail_svg = ? WHERE id = ?").bind(svg, id).run();
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ images (R2)
/** The vizo-mcp proxy reads and writes images with its API token instead of a session cookie. */
async function tokenUser(c: Ctx) {
  const bearer = c.req.header("Authorization")?.match(/^Bearer (vz_\S+)$/)?.[1];
  if (!c.get("user") && bearer) c.set("user", await userForApiToken(c.env.DB, bearer));
}

// Content-addressed (Excalidraw names a file by its SHA-1), so a stored id never changes: cache for good.
app.get("/api/boards/:id/files/:fileId", async (c) => {
  await tokenUser(c);
  const { id } = await boardAccess(c, "viewer");
  const fileId = c.req.param("fileId");
  if (!FILE_ID.test(fileId)) throw new HttpError(404, "Not found");
  let obj = await c.env.FILES.get(fileKey(id, fileId));
  // A board from before R2 may still hold the image in its Durable Object; move it, then serve it.
  if (!obj && (await roomStub(c.env, id).migrateFiles())) obj = await c.env.FILES.get(fileKey(id, fileId));
  if (!obj) throw new HttpError(404, "Image not found");
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "Content-Length": String(obj.size),
      "Cache-Control": "private, max-age=31536000, immutable",
      ETag: obj.httpEtag,
      "X-Content-Type-Options": "nosniff",
      // SVGs opened directly must not run scripts.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
    },
  });
});

/**
 * Editors upload an image's bytes here before (or while) its element syncs; the first upload of an id wins.
 * Browsers use their session; the vizo-mcp proxy uses its API token, so add_image's bytes don't have to
 * fit in an MCP request (capped at 4 MiB).
 */
app.put("/api/boards/:id/files/:fileId", async (c) => {
  await tokenUser(c);
  const { id } = await boardAccess(c, "editor");
  const fileId = c.req.param("fileId");
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_IMAGE_BYTES) throw new HttpError(413, tooLarge());
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  try {
    const meta = await putImage(c.env, id, fileId, bytes, c.req.header("Content-Type"));
    await roomStub(c.env, id).indexFile(id, meta);
    return c.json({ ok: true, id: fileId });
  } catch (e) {
    if (e instanceof ImageError) throw new HttpError(e.status, e.message);
    throw e;
  }
});

// WebSocket → BoardRoom
app.get("/api/boards/:id/ws", async (c) => {
  if (c.req.header("Upgrade") !== "websocket") throw new HttpError(400, "Expected WebSocket upgrade");
  const { id, role, user, locked } = await boardAccess(c, "viewer");
  const actor: Actor = user
    ? { id: user.id, name: user.name, avatarUrl: user.avatar_url, kind: "human" }
    : { id: `anon:${randomToken(6)}`, name: c.req.query("name")?.slice(0, 40) || "Guest", kind: "human" };
  const headers = new Headers(c.req.raw.headers);
  headers.set("X-Vizo-Board", id);
  headers.set("X-Vizo-Role", locked ? "viewer" : role);
  headers.set("X-Vizo-Actor", JSON.stringify(actor));
  return roomStub(c.env, id).fetch(new Request(c.req.raw.url, { headers }));
});

// ------------------------------------------------------------------ export / import
/** Largest .excalidraw scene (elements only; images go through the files route) an import accepts. */
const MAX_SCENE_BYTES = 25_000_000;

/** The board's live elements, for "Download all". Images are fetched from the files route. */
app.get("/api/boards/:id/elements", async (c) => {
  const { id } = await boardAccess(c, "viewer");
  return c.body(await roomStub(c.env, id).sceneJson(), 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
});

/** Replaces the scene with imported elements (upload the images first). The Durable Object parses them. */
app.put("/api/boards/:id/elements", async (c) => {
  const { id, user } = await boardAccess(c, "editor");
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_SCENE_BYTES) throw new HttpError(413, "Scene too large (max 25 MB of elements)");
  const text = await c.req.text();
  if (text.length > MAX_SCENE_BYTES) throw new HttpError(413, "Scene too large (max 25 MB of elements)");
  try {
    const count = await roomStub(c.env, id).importScene(text, { id: user?.id ?? "anon", name: user?.name ?? "Guest", kind: "human" });
    return c.json({ ok: true, count });
  } catch (e) {
    throw new HttpError(400, `Not a valid scene: ${e instanceof Error ? e.message : e}`);
  }
});

// ------------------------------------------------------------------ share links
app.get("/api/boards/:id/shares", async (c) => {
  const { id } = await boardAccess(c, "owner");
  const r = await c.env.DB.prepare("SELECT token, role, created_at FROM share_links WHERE board_id = ? AND revoked_at IS NULL ORDER BY created_at DESC")
    .bind(id)
    .all();
  return c.json(r.results);
});

app.post("/api/boards/:id/shares", async (c) => {
  const { id, user } = await boardAccess(c, "owner");
  const { role } = await c.req.json<{ role: "viewer" | "editor" }>();
  if (role !== "viewer" && role !== "editor") throw new HttpError(400, "role must be viewer or editor");
  const token = randomToken(18);
  await c.env.DB.prepare("INSERT INTO share_links (token, board_id, role, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(token, id, role, user!.id, now())
    .run();
  return c.json({ token, role }, 201);
});

app.delete("/api/boards/:id/shares/:token", async (c) => {
  const { id } = await boardAccess(c, "owner");
  await c.env.DB.prepare("UPDATE share_links SET revoked_at = ? WHERE token = ? AND board_id = ?").bind(now(), c.req.param("token"), id).run();
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ snapshots
app.get("/api/boards/:id/snapshots", async (c) => {
  const { id } = await boardAccess(c, "viewer");
  const r = await c.env.DB.prepare("SELECT id, element_count, actor, created_at FROM board_snapshots WHERE board_id = ? ORDER BY created_at DESC LIMIT 50")
    .bind(id)
    .all();
  return c.json(r.results);
});

app.post("/api/boards/:id/snapshots/:sid/restore", async (c) => {
  const { id, user } = await boardAccess(c, "editor");
  const s = await c.env.DB.prepare("SELECT elements_json, elements_gz FROM board_snapshots WHERE id = ? AND board_id = ?")
    .bind(Number(c.req.param("sid")), id)
    .first<{ elements_json: string; elements_gz: ArrayBuffer | number[] | null }>();
  if (!s) throw new HttpError(404, "snapshot not found");
  const elements = s.elements_gz ? await gunzipJson<El[]>(s.elements_gz) : JSON.parse(s.elements_json);
  await roomStub(c.env, id).restore(elements, {
    id: user?.id ?? "anon",
    name: user?.name ?? "Guest",
    kind: "human",
  });
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ API tokens (for the stdio proxy)
app.get("/api/tokens", async (c) => {
  const u = requireUser(c);
  const r = await c.env.DB.prepare("SELECT id, name, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC").bind(u.id).all();
  return c.json(r.results);
});

app.post("/api/tokens", async (c) => {
  const u = requireUser(c);
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: undefined }));
  const token = `vz_${randomToken(30)}`;
  const id = newId("t");
  await c.env.DB.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, u.id, (name ?? "").trim().slice(0, 60) || "API token", await sha256(token), now())
    .run();
  return c.json({ id, token }, 201);
});

app.delete("/api/tokens/:tid", async (c) => {
  const u = requireUser(c);
  await c.env.DB.prepare("DELETE FROM api_tokens WHERE id = ? AND user_id = ?").bind(c.req.param("tid"), u.id).run();
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ connected agents (OAuth grants)
const oauth = (c: Ctx) => (c.env as Env & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER;

async function userGrants(c: Ctx, userId: string) {
  const grants = [];
  let cursor: string | undefined;
  do {
    const page = await oauth(c).listUserGrants(userId, { cursor });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return grants;
}

app.get("/api/agents", async (c) => {
  const u = requireUser(c);
  const grants = await userGrants(c, u.id);
  const names = new Map<string, string>();
  for (const id of new Set(grants.map((g) => g.clientId))) {
    const client = await oauth(c).lookupClient(id).catch(() => null);
    names.set(id, client?.clientName || (client?.clientUri ? new URL(client.clientUri).host : "") || "Unnamed app");
  }
  // The library keeps Unix seconds; the app shows milliseconds.
  return c.json(
    grants
      .map((g) => ({ id: g.id, client: names.get(g.clientId)!, created_at: g.createdAt * 1000, expires_at: g.expiresAt ? g.expiresAt * 1000 : null }))
      .sort((a, b) => b.created_at - a.created_at),
  );
});

app.delete("/api/agents/:gid", async (c) => {
  const u = requireUser(c);
  await oauth(c).revokeGrant(c.req.param("gid"), u.id);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ account deletion
/** Boards deleted per request, so a big account stays within a request's subrequest limit. */
const DELETE_BATCH = 10;

/**
 * Deletes the signed-in account: every board it owns (for everyone it was shared with), its place
 * on other people's boards, its API tokens, agent grants and sessions, then the user. Boards go
 * DELETE_BATCH at a time: the app calls again while `done` is false. Content the user drew on
 * other people's boards stays on those boards.
 */
app.delete("/api/me", async (c) => {
  const u = requireUser(c);
  const { confirm } = await c.req.json<{ confirm?: string }>().catch(() => ({ confirm: undefined }));
  if (confirm?.trim().toLowerCase() !== u.email.toLowerCase()) throw new HttpError(400, "Type your email address to confirm");
  const owned = await c.env.DB.prepare("SELECT id FROM boards WHERE owner_id = ? LIMIT ?").bind(u.id, DELETE_BATCH + 1).all<{ id: string }>();
  for (const b of owned.results.slice(0, DELETE_BATCH)) await deleteBoard(c.env, b.id);
  if (owned.results.length > DELETE_BATCH) return c.json({ done: false });
  const billing = await billingRow(c.env.DB, u.id);
  if (billing) await cancelSubscription(c.env, billing);
  for (const g of await userGrants(c, u.id)) await oauth(c).revokeGrant(g.id, u.id);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM board_members WHERE user_id = ?").bind(u.id),
    c.env.DB.prepare("DELETE FROM share_links WHERE created_by = ?").bind(u.id),
    c.env.DB.prepare("DELETE FROM api_tokens WHERE user_id = ?").bind(u.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(u.id),
    c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(u.id),
  ]);
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ done: true });
});

// ------------------------------------------------------------------ billing (billing.ts)
app.get("/api/billing", async (c) => {
  const u = requireUser(c);
  return c.json(billingSummary(c.env, (await billingRow(c.env.DB, u.id))!));
});

const requireBilling = (c: Ctx) => {
  if (!billingOn(c.env)) throw new HttpError(404, "Billing is not enabled on this Vizo");
  return requireUser(c);
};
const originOf = (c: Ctx) => new URL(c.req.url).origin;

app.post("/api/billing/checkout", async (c) => {
  const u = requireBilling(c);
  const { interval } = await c.req.json<{ interval?: string }>().catch(() => ({ interval: undefined }));
  if (!interval || !(interval in PRICE_LOOKUP)) throw new HttpError(400, "interval must be month or year");
  const row = (await billingRow(c.env.DB, u.id))!;
  const s = billingSummary(c.env, row).status;
  if (s === "active" || s === "past_due" || s === "free") throw new HttpError(409, "You already have a subscription. Manage it from Settings.");
  return c.json({ url: await checkoutUrl(c.env, u, row, interval as Interval, originOf(c)) });
});

app.post("/api/billing/portal", async (c) => {
  const u = requireBilling(c);
  const row = (await billingRow(c.env.DB, u.id))!;
  if (!row.stripe_customer_id) throw new HttpError(400, "No billing account yet. Subscribe first.");
  return c.json({ url: await portalUrl(c.env, row.stripe_customer_id, originOf(c)) });
});

app.post("/api/billing/webhook", (c) => handleWebhook(c.env, c.req.raw));

// ------------------------------------------------------------------ MCP OAuth consent
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

app.get("/authorize", async (c) => {
  const user = c.get("user");
  if (!user) {
    const url = new URL(c.req.url);
    const next = `${url.pathname}${url.search}`;
    const cfg = c.env.DEV_LOGIN === "true" && !c.env.GOOGLE_CLIENT_ID ? "/auth/dev-login" : "/auth/google/login";
    return c.redirect(`${cfg}?next=${encodeURIComponent(next)}`);
  }
  const req = await oauth(c).parseAuthRequest(c.req.raw);
  const d = await oauth(c).describeConsent(req);
  const tx = await oauth(c).beginConsent(req);
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ${esc(d.clientName)} · Vizo</title>
<style>body{font-family:system-ui,sans-serif;background:#f8f9fa;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;border-radius:12px;box-shadow:0 2px 12px #0001;padding:32px;max-width:420px}
h1{font-size:20px;margin:0 0 12px}p{color:#495057;line-height:1.5}code{background:#f1f3f5;padding:2px 6px;border-radius:4px}
.row{display:flex;gap:12px;margin-top:24px}button{flex:1;padding:10px;border-radius:8px;border:1px solid #ced4da;background:#fff;font-size:15px;cursor:pointer}
button.primary{background:#6741d9;color:#fff;border-color:#6741d9}</style></head><body><div class="card">
<h1>Allow <b>${esc(d.clientName)}</b> to use Vizo?</h1>
<p>Signed in as <b>${esc(user.name)}</b> (${esc(user.email)}).</p>
<p>This AI client will be able to <b>read and draw on every board you can access</b>, acting as you.</p>
<p>It will redirect to <code>${esc(d.redirectHost)}</code>${d.redirectIsLoopback ? " (an app on this computer)" : ""}.</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(tx.handle)}">
<div class="row"><button name="decision" value="deny">Deny</button><button class="primary" name="decision" value="approve">Allow</button></div>
</form></div></body></html>`;
  const res = c.html(html);
  tx.headers.forEach((v, k) => res.headers.append(k, v));
  return res;
});

app.post("/authorize", async (c) => {
  const user = requireUser(c);
  const form = await c.req.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth(c).denyConsent(c.req.raw, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth(c).approveConsent(c.req.raw, handle);
  const { redirectTo } = await oauth(c).completeAuthorization({
    request: approved.request,
    userId: user.id,
    metadata: { label: user.email },
    scope: approved.request.scope,
    props: { userId: user.id, name: user.name, email: user.email, avatarUrl: user.avatar_url },
  });
  const headers = new Headers(approved.headers);
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
});
