import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createSession, deleteSession, randomToken, sessionUser, upsertGoogleUser, type User } from "./db";

export const SESSION_COOKIE = "vizo_session";
const STATE_COOKIE = "vizo_oauth_state";

export type AppEnv = { Bindings: Env; Variables: { user: User | null } };

const secure = (c: Context) => new URL(c.req.url).protocol === "https:";

export async function loadUser(c: Context<AppEnv>): Promise<User | null> {
  const sid = getCookie(c, SESSION_COOKIE);
  if (!sid) return null;
  return sessionUser(c.env.DB, sid);
}

/**
 * Whether a Google account that has no Vizo user yet may create one. SIGNUPS="invite" (closed
 * testing) admits only the emails in the TESTER_EMAILS secret (comma-separated); anything else,
 * including unset, lets anyone join. Existing users can always sign in.
 */
export function mayJoin(env: { SIGNUPS?: string; TESTER_EMAILS?: string }, email: string): boolean {
  if (env.SIGNUPS !== "invite") return true;
  const testers = String(env.TESTER_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return testers.includes(email.trim().toLowerCase());
}

/** Only allow same-origin relative redirects. */
export function safeNext(next: string | undefined | null): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return "/app";
  return next;
}

export function googleLogin(c: Context<AppEnv>) {
  if (!c.env.GOOGLE_CLIENT_ID) return c.text("Google OAuth is not configured (set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).", 500);
  const origin = new URL(c.req.url).origin;
  const state = `${randomToken(16)}.${btoa(safeNext(c.req.query("next")))}`;
  setCookie(c, STATE_COOKIE, state, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/auth", maxAge: 600 });
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", c.env.GOOGLE_CLIENT_ID);
  u.searchParams.set("redirect_uri", `${origin}/auth/google/callback`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "openid email profile");
  u.searchParams.set("state", state);
  u.searchParams.set("prompt", "select_account");
  return c.redirect(u.toString());
}

export async function googleCallback(c: Context<AppEnv>) {
  const state = c.req.query("state");
  const code = c.req.query("code");
  const expected = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: "/auth" });
  if (!code || !state || state !== expected) return c.text("Invalid OAuth state. Please try signing in again.", 400);
  const origin = new URL(c.req.url).origin;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${origin}/auth/google/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) return c.text(`Google token exchange failed: ${await tokenRes.text()}`, 502);
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!infoRes.ok) return c.text("Failed to fetch Google profile", 502);
  const info = (await infoRes.json()) as { sub: string; email: string; name?: string; picture?: string; email_verified?: boolean };
  if (!info.email_verified) return c.text("Google account email is not verified", 403);
  const user = await upsertGoogleUser(c.env.DB, { sub: info.sub, email: info.email, name: info.name ?? info.email, picture: info.picture }, (email) =>
    mayJoin(c.env, email),
  );
  if (!user) return c.redirect("/app/login?closed=1");
  await startSession(c, user.id);
  let next = "/app";
  try {
    next = safeNext(atob(state.split(".")[1] ?? ""));
  } catch {}
  return c.redirect(next);
}

export async function startSession(c: Context<AppEnv>, userId: string) {
  const sid = await createSession(c.env.DB, userId);
  setCookie(c, SESSION_COOKIE, sid, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/", maxAge: 30 * 24 * 3600 });
}

export async function logout(c: Context<AppEnv>) {
  const sid = getCookie(c, SESSION_COOKIE);
  if (sid) await deleteSession(c.env.DB, sid);
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
}

/** Local-only login without Google (requires DEV_LOGIN=true in .dev.vars). */
export async function devLogin(c: Context<AppEnv>) {
  if (c.env.DEV_LOGIN !== "true") return c.notFound();
  const name = c.req.query("name") || "Dev User";
  const email = `${name.toLowerCase().replace(/[^a-z0-9]+/g, ".")}@dev.local`;
  const user = (await upsertGoogleUser(c.env.DB, { sub: `dev:${email}`, email, name }))!;
  await startSession(c, user.id);
  return c.redirect(safeNext(c.req.query("next")));
}
