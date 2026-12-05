import { BILLING_COLUMNS, hasAccess, TRIAL_MS, type BillingRow } from "./billing";

export type Role = "owner" | "editor" | "viewer";

export interface User {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
}

export interface Board {
  id: string;
  owner_id: string;
  title: string;
  created_at: number;
  updated_at: number;
}

export const now = () => Date.now();

export function randomToken(bytes = 24): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const newId = (prefix: string) => `${prefix}_${randomToken(12)}`;

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- users & sessions ----------
/** Signs in a Google account, creating its user if `mayCreate` allows; null if it may not join. */
export async function upsertGoogleUser(
  db: D1Database,
  p: { sub: string; email: string; name: string; picture?: string },
  mayCreate: (email: string) => boolean = () => true,
): Promise<User | null> {
  const existing = await db.prepare("SELECT id FROM users WHERE google_sub = ?").bind(p.sub).first<{ id: string }>();
  if (existing) {
    await db
      .prepare("UPDATE users SET email = ?, name = ?, avatar_url = ? WHERE id = ?")
      .bind(p.email, p.name, p.picture ?? null, existing.id)
      .run();
    return { id: existing.id, email: p.email, name: p.name, avatar_url: p.picture ?? null };
  }
  if (!mayCreate(p.email)) return null;
  const id = newId("u");
  await db
    .prepare("INSERT INTO users (id, google_sub, email, name, avatar_url, created_at, trial_ends_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, p.sub, p.email, p.name, p.picture ?? null, now(), now() + TRIAL_MS)
    .run();
  return { id, email: p.email, name: p.name, avatar_url: p.picture ?? null };
}

export const getUser = (db: D1Database, id: string) =>
  db.prepare("SELECT id, email, name, avatar_url FROM users WHERE id = ?").bind(id).first<User>();

const SESSION_TTL = 30 * 24 * 3600 * 1000;

export async function createSession(db: D1Database, userId: string): Promise<string> {
  const id = randomToken(32);
  await db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").bind(await sha256(id), userId, now() + SESSION_TTL).run();
  return id;
}

export async function sessionUser(db: D1Database, sessionId: string): Promise<User | null> {
  return db
    .prepare(
      "SELECT u.id, u.email, u.name, u.avatar_url FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?",
    )
    .bind(await sha256(sessionId), now())
    .first<User>();
}

export async function deleteSession(db: D1Database, sessionId: string) {
  await db.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256(sessionId)).run();
}

// ---------- boards ----------
export async function createBoard(db: D1Database, ownerId: string, title: string): Promise<Board> {
  const b: Board = { id: newId("b"), owner_id: ownerId, title, created_at: now(), updated_at: now() };
  await db
    .prepare("INSERT INTO boards (id, owner_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .bind(b.id, b.owner_id, b.title, b.created_at, b.updated_at)
    .run();
  return b;
}

export const getBoard = (db: D1Database, id: string) =>
  db.prepare("SELECT id, owner_id, title, created_at, updated_at FROM boards WHERE id = ?").bind(id).first<Board>();

export async function listBoards(db: D1Database, userId: string) {
  const r = await db
    .prepare(
      `SELECT b.id, b.title, b.owner_id, b.created_at, b.updated_at, 'owner' AS role, u.name AS owner_name,
              b.thumbnail_svg IS NOT NULL AS has_thumbnail
         FROM boards b JOIN users u ON u.id = b.owner_id WHERE b.owner_id = ?1
       UNION ALL
       SELECT b.id, b.title, b.owner_id, b.created_at, b.updated_at, m.role, u.name AS owner_name,
              b.thumbnail_svg IS NOT NULL AS has_thumbnail
         FROM board_members m JOIN boards b ON b.id = m.board_id JOIN users u ON u.id = b.owner_id WHERE m.user_id = ?1
       ORDER BY updated_at DESC LIMIT 200`,
    )
    .bind(userId)
    .all();
  return r.results;
}

export interface Access {
  role: Role;
  /** The owner has no trial or subscription (billing.ts): everyone, the owner included, may only view. */
  locked: boolean;
}

/** Effective role of a user and/or share-link bearer on a board (highest wins), and whether the board is locked. */
export async function resolveRole(env: Env, boardId: string, userId: string | null, shareToken: string | null): Promise<Access | null> {
  const db = env.DB;
  const board = await db
    .prepare(`SELECT b.owner_id, ${BILLING_COLUMNS.split(", ").map((c) => `u.${c}`).join(", ")} FROM boards b JOIN users u ON u.id = b.owner_id WHERE b.id = ?`)
    .bind(boardId)
    .first<BillingRow & { owner_id: string }>();
  if (!board) return null;
  const locked = !hasAccess(env, board);
  let role: Role | null = null;
  const rank = { viewer: 1, editor: 2, owner: 3 } as const;
  const bump = (r: Role | null | undefined) => {
    if (r && (!role || rank[r] > rank[role])) role = r;
  };
  if (userId) {
    if (board.owner_id === userId) return { role: "owner", locked };
    const m = await db.prepare("SELECT role FROM board_members WHERE board_id = ? AND user_id = ?").bind(boardId, userId).first<{ role: Role }>();
    bump(m?.role);
  }
  if (shareToken) {
    const s = await db
      .prepare("SELECT role FROM share_links WHERE token = ? AND board_id = ? AND revoked_at IS NULL")
      .bind(shareToken, boardId)
      .first<{ role: Role }>();
    bump(s?.role);
  }
  const r = role as Role | null;
  return r ? { role: r, locked } : null;
}

// ---------- api tokens ----------
export async function userForApiToken(db: D1Database, token: string): Promise<User | null> {
  const hash = await sha256(token);
  const u = await db
    .prepare("SELECT u.id, u.email, u.name, u.avatar_url, t.id AS token_id FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?")
    .bind(hash)
    .first<User & { token_id: string }>();
  if (!u) return null;
  await db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").bind(now(), u.token_id).run();
  return { id: u.id, email: u.email, name: u.name, avatar_url: u.avatar_url };
}
