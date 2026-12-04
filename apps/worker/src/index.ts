import { env as globalEnv } from "cloudflare:workers";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp";
import { app } from "./app";
import { userForApiToken } from "./db";
import { createServer } from "./mcp/server";

export { BoardRoom } from "./room";

const list = (v: unknown) =>
  String(v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const allowedHostnames = list(globalEnv.ALLOWED_HOSTNAMES);
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
  ...(allowedHostnames.length ? { allowedHostnames } : {}),
});

/**
 * Public origins this deployment serves (comma-separated PUBLIC_URL; first = primary).
 * Each origin gets its own OAuth provider so the advertised MCP resource (RFC 9728)
 * matches the hostname the client actually connected to.
 */
const origins = list(globalEnv.PUBLIC_URL || "http://localhost:8787").map((u) => u.replace(/\/$/, ""));

function providerFor(publicUrl: string) {
  const resource = `${publicUrl}/mcp`;
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: { fetch: mcpHandler as any },
    defaultHandler: app as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["boards"],
    resourceMetadata: { resource },
    // Personal API tokens (vz_…) for the stdio proxy and headless agents.
    resolveExternalToken: async ({ token, env }) => {
      if (!token.startsWith("vz_")) return null;
      const user = await userForApiToken(env.DB, token);
      if (!user) return null;
      return {
        props: { userId: user.id, name: user.name, email: user.email, avatarUrl: user.avatar_url },
        audience: resource,
      };
    },
  });
}

const providers = new Map(origins.map((o) => [new URL(o).host, providerFor(o)]));
const primary = providers.get(new URL(origins[0]).host)!;
const primaryOrigin = origins[0];

/** Pages from before the app moved to /app (links in docs, chats, older vizo-mcp output). */
const LEGACY_PAGE = /^\/(?:b\/[^/]+|login|settings)\/?$/;

/**
 * Where a page request should go instead, if anywhere: the app's old paths move under /app, and
 * pages on the other PUBLIC_URL hosts go to the primary one. API, auth, MCP and OAuth routes are
 * never redirected, so agents and tokens set up with another host keep working.
 */
function pageRedirect(url: URL): string | null {
  const legacy = LEGACY_PAGE.test(url.pathname);
  const page = legacy || url.pathname === "/" || url.pathname === "/app" || url.pathname.startsWith("/app/");
  if (!page) return null;
  const secondary = providers.has(url.host) && url.origin !== primaryOrigin;
  if (!legacy && !secondary) return null;
  return `${secondary ? primaryOrigin : url.origin}${legacy ? "/app" : ""}${url.pathname}${url.search}`;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (request.method === "GET" || request.method === "HEAD") {
      const page = pageRedirect(url);
      if (page) return Response.redirect(page, 301);
      // "/" is the marketing page; the app lives under /app.
      if (url.pathname === "/") return env.ASSETS.fetch(new Request(new URL("/landing", url), request));
      if (url.pathname === "/app" || url.pathname.startsWith("/app/")) return env.ASSETS.fetch(request); // the SPA's index.html
    }
    const host = url.host;
    return (providers.get(host) ?? primary).fetch(request, env, ctx);
  },

  /** Daily cleanup (triggers.crons): expired sign-in sessions, and expired or orphaned agent grants and tokens in KV. */
  async scheduled(_event: ScheduledController, env: Env) {
    await env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(Date.now()).run();
    await primary.purgeExpiredData(env);
  },
} satisfies ExportedHandler<Env>;
