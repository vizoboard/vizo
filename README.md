# Vizo

A collaborative whiteboard where people **and AI agents** draw together. Agents connect over MCP and draw flowcharts, architecture/component diagrams, UML (class, sequence, state) and mind maps that appear live in everyone's browser.

- Canvas: [Excalidraw](https://github.com/excalidraw/excalidraw)
- Backend: one Cloudflare Worker — Hono API, a `BoardRoom` Durable Object per board (live scene + WebSockets), D1 (users, boards, share links, tokens, history), KV (OAuth grants)
- MCP: Streamable HTTP at `/mcp` with OAuth 2.1 (Google sign-in), or personal API tokens; `vizo-mcp` stdio proxy for stdio-only clients

```
browser (Excalidraw) ──WS──▶ Worker ──▶ BoardRoom DO (scene, presence) ──alarm──▶ D1 snapshots
AI agent ──HTTP /mcp (OAuth | vz_ token)──▶ MCP handler ──RPC──▶ BoardRoom DO ──broadcast──▶ browsers   (no diagram layout)
AI agent ──stdio──▶ vizo-mcp (lays diagrams out locally) ──HTTP /mcp──▶ …
```

## Layout

| Path | What |
|---|---|
| `apps/web` | Vite + React + Excalidraw client under `/app` (dashboard, board, sharing, history, agent setup page), and the landing page served at `/` (`landing.html`) |
| `apps/worker` | Worker entry (`src/index.ts`), REST API + Google OAuth (`src/app.ts`, `src/auth.ts`), `BoardRoom` DO (`src/room.ts`), MCP tools (`src/mcp/server.ts`), D1 migrations |
| `packages/diagram` | DOM-free diagram engine: zod specs, ELK/custom layouts, Excalidraw element factory, board summarizer. Shared by worker and web |
| `packages/mcp-stdio` | `vizo-mcp` stdio ⇄ HTTP proxy |

## Local development

Requires Node 22 and pnpm 10.

```sh
pnpm install
cp apps/worker/.dev.vars.example apps/worker/.dev.vars   # DEV_LOGIN=true enables password-less local sign-in
pnpm --filter @vizo/worker db:migrate:local
pnpm dev            # builds the web app, then runs wrangler dev on http://localhost:8787
```

- Open http://localhost:8787/app and use **Dev sign-in** (or set `GOOGLE_CLIENT_ID/SECRET` in `.dev.vars`).
- For hot-reloading UI work run `pnpm dev:web` (Vite on :5173, proxies `/api` + `/auth` to :8787) alongside `pnpm --filter @vizo/worker dev`.
- http://localhost:8787/dev/preview renders every sample diagram in both styles — handy when tuning layouts.

Tests: `pnpm test` (diagram engine unit tests + Worker integration tests in workerd).

## Connect an agent

On the **Connect AI agents** page (`/app/settings`) you'll find copy-paste commands. In short:

```sh
# Recommended: the vizo-mcp proxy with a personal API token (create one on /app/settings); has every tool
claude mcp add vizo -- npx -y vizo-mcp@latest --url https://<your-host> --token vz_…

# Remote MCP with OAuth (browser sign-in + consent): no auto-laid-out diagrams (those need vizo-mcp)
claude mcp add --transport http vizo https://<your-host>/mcp
```

### Where diagrams are laid out

- **Rule: keep CPU off the Worker.** Heavy work (layout, image decoding/hashing/base64, export rendering, URL downloads) runs in `vizo-mcp` or the browser; the Worker checks access and moves bytes. (A Free-plan Worker gets 10 ms of CPU per request.)
- **`vizo-mcp` proxy:** runs the layout on the agent's machine and sends the finished elements to a proxy-only tool, `put_diagram_elements` (enabled by the `X-Vizo-Proxy` header, hidden from the agent). The Worker only validates, places and stores them.
- **Direct HTTP clients** get no `draw_diagram` / `update_diagram` (the server's instructions say why); the Worker bundle doesn't include ELK at all. They keep the primitives: shapes, connectors, notes, images, highlight.
- **Images through the proxy:** `add_image` with a `path`, `url` or `dataURL` is read, downloaded or decoded by the proxy and PUT to `/api/boards/:id/files/<sha1>` with its API token; the tool call then carries only the `fileId`. `export_image` asks `get_board_scene` for image references and downloads them from the same route.
- **Image export (proxy only):** `vizo-mcp` adds an `export_image` tool that renders PNG/SVG on the agent's machine (`packages/diagram/src/export/svg.ts`, a port of Excalidraw's SVG export, plus resvg for PNG). The Worker only returns the raw scene via the proxy-only `get_board_scene`, so no rendering runs on Cloudflare.
- **Images in diagrams:** the proxy asks the Worker for the stored images' natural sizes (proxy-only `get_image_sizes`) and lays out image nodes itself; the Worker checks that every image element's file is on the board.
- **Version rule:** the proxy's `LAYOUT_VERSION` (in `packages/diagram/src/render.ts`) must be between the server's `MIN_LAYOUT_VERSION` and `LAYOUT_VERSION`. Otherwise the server refuses the call (nothing is drawn) and the agent is told to update `vizo-mcp`; there is no fallback to server-side layout. An older proxy that is still accepted gets a note with the result saying what it couldn't draw (v1 drops node images; v2 draws `beside` images inside their nodes). **Bump `LAYOUT_VERSION` whenever a change makes the same spec render differently** (ids, geometry, styling, spec schema), and release a matching `vizo-mcp`.

Then ask e.g. *"Create a Vizo board and explain this repo's architecture with a component diagram and a sequence diagram of the main request flow."*

### MCP tools

| Tool | Purpose |
|---|---|
| `list_boards`, `create_board`, `get_board` | Find/create boards; semantic summary of what's on a board (diagrams, shapes with text, connectors, who's online) |
| `draw_diagram` | **Main tool.** Semantic spec → auto-laid-out diagram in a titled frame. Kinds: `flowchart`, `component`, `class`, `sequence`, `state`, `mindmap`; `style: sketch|clean` |
| `get_diagram`, `update_diagram`, `delete_diagram` | Edit a diagram by its spec; updates morph in place (stable element ids) |
| `add_shapes`, `connect`, `update_elements`, `delete_elements` | Free-form primitives (rect/ellipse/diamond/text/sticky/code, bound arrows) |
| `add_image` | Upload a PNG/JPEG/GIF/WebP/BMP/SVG (≤ 20 MB) from a URL, a local `path` via `vizo-mcp`, or a data URL (≤ ~3 MB: MCP requests are capped at 4 MiB), and place it; or place one already on the board by `fileId`. Its `fileId` can be a flowchart/component node's `image`, which draws the node as a card with the picture above its label |
| `annotate` | Sticky-note callout pointing at an element |
| `highlight` | Point at elements: agent cursor + selection outline in every viewer's browser; viewers auto-follow |
| `get_user_selection` | What humans currently have selected ("explain this") |

Plus resource `vizo://boards/{boardId}` and prompt `explain-codebase`.

## Self-hosting

The self-hosted Vizo is the whole product: every feature, no paid tiers. It runs on your own Cloudflare account, and the Workers Free plan is enough for a small team (D1, KV, R2 and SQLite-backed Durable Objects all have free allowances; Cloudflare may ask for a payment method before it enables R2).

You need Node 22, pnpm 10, a Cloudflare account (`npx wrangler login`) and a Google Cloud project for sign-in.

1. **Create the resources:**
   ```sh
   pnpm install
   cd apps/worker
   npx wrangler d1 create vizo                 # prints a database_id
   npx wrangler kv namespace create vizo-oauth # prints an id (the binding stays OAUTH_KV)
   npx wrangler r2 bucket create vizo-files    # board images (binding FILES)
   ```
2. **Edit `apps/worker/wrangler.jsonc`.** It holds the config of the hosted Vizo; replace:
   - `d1_databases[0].database_id` and `kv_namespaces[0].id` with the ids printed above;
   - `routes` with your own custom domain(s), or delete `routes` to serve from `vizo.<your-subdomain>.workers.dev`;
   - `vars.PUBLIC_URL` with your https origin(s), comma-separated, primary first (each is an MCP OAuth resource id; pages on the others redirect to the primary, while `/api`, `/auth` and `/mcp` keep working on every host);
   - `vars.ALLOWED_HOSTNAMES` with your custom hostnames (the MCP endpoint checks `Host`; `workers.dev` is always allowed).
   - `vars.SIGNUPS` with `"open"` to let anyone with a Google account join, or keep `"invite"` and list who may join in a secret: `npx wrangler secret put TESTER_EMAILS` (comma-separated emails). Existing users can always sign in.
3. **Set up Google sign-in:** Google Cloud console → APIs & Services → Credentials → OAuth client ID (Web application), with the authorized redirect URI `https://<your-host>/auth/google/callback` for each host. Then:
   ```sh
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```
4. **Create the tables and deploy:**
   ```sh
   npx wrangler d1 migrations apply vizo --remote
   cd ../.. && pnpm run deploy   # `pnpm deploy` (without run) is a different, built-in pnpm command
   ```
5. **Connect agents** with `npx -y vizo-mcp@latest --url https://<your-host> --token vz_…` (see [Connect an agent](#connect-an-agent)); the published `vizo-mcp` works with any Vizo server whose layout version it matches.

Billing is off unless you set `STRIPE_SECRET_KEY`, so a self-hosted Vizo has no trial, no limits and no payment pages.

To update, pull, run `npx wrangler d1 migrations apply vizo --remote` in `apps/worker` and `pnpm run deploy` again. Never set `DEV_LOGIN` in production: it lets anyone sign in without Google.

## License

- The Vizo server and web app (`apps/`) are licensed under the [GNU AGPL v3](LICENSE): you may use, modify, self-host and redistribute them, including commercially, but if you run a modified version as a network service you must offer its users your changes' source.
- `vizo-mcp` (`packages/mcp-stdio`) and the diagram engine it bundles (`packages/diagram`) are [MIT](packages/mcp-stdio/LICENSE), so they can be embedded anywhere.
- Third-party code and fonts (Excalidraw is MIT; its fonts are mostly SIL OFL 1.1) are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Contributions are welcome under the [Contributor License Agreement](CLA.md): see [CONTRIBUTING.md](CONTRIBUTING.md).

## Design notes

- **Sync** uses Excalidraw's own reconciliation (per-element `version`, tie-break on lower `versionNonce`) in the Durable Object — no CRDT. Server-authored (agent) writes always win by bumping the version.
- **Layout** runs in `vizo-mcp`: ELK `layered` with orthogonal routing for graph kinds (Excalidraw elbow arrows, so they re-route when people drag nodes), custom layouts for sequence diagrams and mind maps. Text is sized with glyph-width tables extracted from Excalidraw's fonts.
- Every generated element carries `customData.vizo = { diagramId, role, ref }`, so `get_board` can separate AI diagrams from human additions and `update_diagram` can diff.
- History: the DO snapshots the scene to D1 ~10 s after changes (last 50 kept); restore from the board menu → History.
- **Download all / Import** (dashboard) move boards as standard `.excalidraw` files, images inlined, so they also open at excalidraw.com. The browser builds and reads the zip (`apps/web/src/lib/backup.ts`, fflate); the Worker only serves `GET /api/boards/:id/elements` (the stored JSON, joined without parsing) and accepts `PUT` of the same, which the Durable Object parses. Import uploads images through the files route first.
- **Deleting an account** (Settings → Delete account, `DELETE /api/me`) deletes every board the user owns (D1 rows, the Durable Object, its images), removes them from other people's boards, and deletes their API tokens, agent grants (OAuth, in KV) and sessions, then the user. Boards go 10 per request; the app repeats the call until done. A daily cron (`triggers.crons`, the `scheduled` handler in `src/index.ts`) deletes expired sessions and purges expired agent grants and tokens.
- **Billing** (Vizo Cloud only; `apps/worker/src/billing.ts`) is on when `STRIPE_SECRET_KEY` is set. Every account starts a 14-day trial without a card (`users.trial_ends_at`); Settings → Plan subscribes through Stripe Checkout ($5/month or $48/year, prices found by the lookup keys `vizo_monthly` and `vizo_yearly`; days left in the trial become a Stripe trial, so subscribing early costs nothing extra) and opens the Stripe customer portal for changes and cancelling. The webhook (`/api/billing/webhook`: `checkout.session.completed`, `customer.subscription.*`) verifies the signature, then re-reads the customer's subscriptions from Stripe and stores the live one, so retries and out-of-order events are harmless. An owner without a trial or a live subscription (`active`, `trialing`, `past_due`) can't create boards, and their boards are view-only for everyone, agents included (HTTP 402, MCP tool error); viewing, export, share-link management and deletion still work. `users.comped = 1` exempts an account. Deleting an account cancels its subscription. Stripe is called with `fetch`, not the SDK, to keep the Worker small.
  - Setup: `STRIPE_SECRET_KEY=sk_… node scripts/stripe-setup.mjs https://<host>` creates the product, prices and webhook endpoint and prints the webhook secret; save the customer portal settings once in the Stripe Dashboard. Then `wrangler secret put` `STRIPE_WEBHOOK_SECRET` and `STRIPE_SECRET_KEY`, using a restricted key with write access to Customers, Checkout Sessions, Customer portal and Subscriptions, and read access to Prices. `STRIPE_TAX=on` turns on Stripe Tax in Checkout, once tax registrations are set up in Stripe.
  - Not built yet: deleting boards 90 days after a lapse, and the reminder emails before it.
- **Images** live in R2 at `boards/<boardId>/<fileId>` (`apps/worker/src/files.ts`); the DO only indexes them (`file_meta`: type, size). The WebSocket carries elements only: browsers `PUT` new images to `/api/boards/:id/files/:fileId` and `GET` the ones their elements show, cached as immutable (the id is a content hash). Ids are write-once per board. Once a day, after a snapshot, the DO deletes images that no element, deleted element (kept 30 days) or stored snapshot has referenced for 7 days; deleting a board deletes its images. Boards from before R2 move their images over the first time they're opened or read.
