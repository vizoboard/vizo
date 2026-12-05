/**
 * Vizo MCP server: tools that let AI agents read and draw on boards.
 * Stateless (one McpServer per request); all state lives in D1 + BoardRoom DOs.
 */
import { env } from "cloudflare:workers";
import { McpServer, ResourceTemplate, type McpRequestContext } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp";
import { z } from "zod";
import {
  buildAnnotation,
  buildConnector,
  buildShape,
  ConnectInput,
  dataURLToBytes,
  fitSize,
  image,
  IMAGE_TYPES,
  LAYOUT_VERSION,
  MIN_LAYOUT_VERSION,
  Near,
  moveRender,
  type RenderResult,
  describeElements,
  DiagramSpec,
  elementBounds,
  nextFreeOrigin,
  PALETTE,
  parseSpec,
  placeNear,
  randomId,
  ShapeInput,
  SpecError,
  summarizeScene,
  Color,
  type El,
} from "@vizo/diagram";
import { createBoard, getBoard, listBoards, resolveRole, type Role } from "../db";
import { roomStub } from "../app";
import type { Actor } from "../room";
import { ImageError, imagesAsDataURLs, MAX_IMAGE_BYTES, putImage, tooLarge } from "../files";
import { billingRow, hasAccess, lockedMessage } from "../billing";
import { INSTRUCTIONS, DIRECT_NOTE, EXPLAIN_PROMPT, SPEC_GUIDE } from "./docs";

interface Props {
  userId: string;
  name: string;
  email: string;
  avatarUrl?: string | null;
}

class ToolError extends Error {}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const json = (v: unknown) => text(JSON.stringify(v, null, 1));

function me(): Props {
  const p = getMcpAuthContext()?.props as Props | undefined;
  if (!p?.userId) throw new ToolError("Not authenticated");
  return p;
}

const actorOf = (p: Props): Actor => ({ id: p.userId, name: p.name, avatarUrl: p.avatarUrl, kind: "agent" });

/** Accepts a raw board id or a full board URL. */
function boardIdFrom(input: string): string {
  const m = input.match(/\/b\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : input.trim();
}

async function access(boardRef: string, need: Role) {
  const p = me();
  const boardId = boardIdFrom(boardRef);
  const access = await resolveRole(env, boardId, p.userId, null);
  if (!access) throw new ToolError(`Board '${boardId}' not found or you have no access. Use list_boards.`);
  const { role, locked } = access;
  const rank = { viewer: 1, editor: 2, owner: 3 };
  if (rank[role] < rank[need]) throw new ToolError(`You only have ${role} access to this board.`);
  if (locked && need === "editor") throw new ToolError(lockedMessage(role));
  return { p, boardId, room: roomStub(env, boardId), actor: actorOf(p) };
}

function safe<A>(fn: (args: A) => Promise<{ content: { type: "text"; text: string }[] }>) {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      const msg = e instanceof SpecError || e instanceof ToolError ? e.message : `Error: ${(e as Error).message ?? e}`;
      if (!(e instanceof SpecError || e instanceof ToolError)) console.error(e);
      return { ...text(msg), isError: true };
    }
  };
}

const BoardRef = z.string().min(1).describe("Board id (e.g. 'b_xxx') or full board URL");
const Placement = z
  .object({
    x: z.number().optional(),
    y: z.number().optional(),
    near: z.string().optional().describe("Element id or diagramId to place next to"),
    side: z.enum(["right", "left", "above", "below"]).optional(),
  })
  .optional()
  .describe("Where to put the diagram. Default: to the right of existing content.");

/** What an older proxy's layout leaves out of this spec, if anything (see LAYOUT_VERSION's history). */
function olderProxyMisses(version: number, spec: unknown): string | null {
  if (version >= LAYOUT_VERSION) return null;
  const nodes = ((spec as { nodes?: unknown })?.nodes ?? []) as { image?: unknown; imagePlacement?: unknown }[];
  const images = Array.isArray(nodes) ? nodes.filter((n) => n?.image) : [];
  if (version < 2 && images.length) return "node images were not drawn";
  if (version < 3 && images.some((n) => n.imagePlacement === "beside")) return 'images with imagePlacement "beside" were drawn inside their nodes';
  return null;
}

/** Header the vizo-mcp proxy sends (value: its LAYOUT_VERSION); unlocks put_diagram_elements. */
export const PROXY_HEADER = "x-vizo-proxy";
const DIAGRAM_ID = /^d-[A-Za-z0-9_-]{4,40}$/;
const MAX_RENDERED_ELEMENTS = 5000;
const RENDERED_TYPES = new Set(["rectangle", "ellipse", "diamond", "text", "arrow", "line", "frame", "image"]);
/** add_image's default: natural size, scaled down so the longer side is at most this. */
const DEFAULT_IMAGE_MAX_SIDE = 600;
/**
 * Direct MCP clients may send a small image inline. Kept small because parsing and decoding it is
 * Worker CPU; vizo-mcp uploads images over HTTP instead (see the files route).
 */
const MAX_DATA_URL_CHARS = 1_400_000;
/** draw_diagram reached the server: only an outdated proxy (or one with local layout broken) does that. */
const NEEDS_LOCAL_LAYOUT = "This server doesn't lay out diagrams; vizo-mcp does it on your machine. Update vizo-mcp (`npx -y vizo-mcp@latest`) and restart your MCP client.";

/** Download an image for a direct client (vizo-mcp downloads URLs itself). Only copies bytes: no hashing or decoding. */
async function fetchImage(raw: string): Promise<Uint8Array> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError(`url '${raw}' is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ToolError("url must be http(s)");
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "image/*", "user-agent": "Mozilla/5.0 (compatible; Vizo/1.0; image fetch for a whiteboard)" }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new ToolError(`Couldn't fetch ${url.href}: ${(e as Error).message ?? e}`);
  }
  if (!res.ok || !res.body) throw new ToolError(`Couldn't fetch ${url.href}: HTTP ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) throw new ToolError(tooLarge());
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new ToolError(tooLarge());
    parts.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}


type Access = Awaited<ReturnType<typeof access>>;

/**
 * Validate elements rendered by a client. The trust level matches a browser editor (who can already
 * send arbitrary elements over the WebSocket); this only keeps a diagram confined to its own ids and
 * resets sync metadata so the room assigns versions and z-order itself.
 */
function checkRendered(raw: Record<string, unknown>[], diagramId: string): RenderResult {
  const frameId = `${diagramId}.frame`;
  const seen = new Set<string>();
  const elements = raw.map((r, i) => {
    const e = r as unknown as El;
    const where = `elements[${i}]`;
    if (typeof e.id !== "string" || !e.id.startsWith(`${diagramId}.`)) throw new ToolError(`${where}: id must start with '${diagramId}.'`);
    if (seen.has(e.id)) throw new ToolError(`${where}: duplicate id '${e.id}'`);
    seen.add(e.id);
    if (!RENDERED_TYPES.has(e.type)) throw new ToolError(`${where}: unsupported type '${e.type}'`);
    for (const k of ["x", "y", "width", "height"] as const) {
      if (typeof e[k] !== "number" || !Number.isFinite(e[k])) throw new ToolError(`${where}: ${k} must be a finite number`);
    }
    if (e.id !== frameId && e.frameId !== frameId) throw new ToolError(`${where}: frameId must be '${frameId}'`);
    if ((e.customData as any)?.vizo?.diagramId !== diagramId) throw new ToolError(`${where}: customData.vizo.diagramId must be '${diagramId}'`);
    const { index: _i, updated: _u, versionNonce: _n, ...rest } = e as El & Record<string, unknown>;
    return { ...rest, version: 1, isDeleted: false } as El;
  });
  const frame = elements.find((e) => e.id === frameId);
  if (!frame || frame.type !== "frame") throw new ToolError(`Missing frame element '${frameId}'`);
  return { elements, frameId, bounds: { minX: frame.x, minY: frame.y, maxX: frame.x + frame.width, maxY: frame.y + frame.height } };
}

export function createServer(ctx: McpRequestContext): McpServer {
  const origin = ctx.requestInfo ? new URL(ctx.requestInfo.url).origin : "";
  const boardUrl = (id: string) => `${origin}/app/b/${id}`;

  const viaProxy = !!ctx.requestInfo?.headers.has(PROXY_HEADER);
  const server = new McpServer({ name: "vizo", version: "0.1.0" }, { instructions: viaProxy ? INSTRUCTIONS : `${INSTRUCTIONS}\n\n${DIRECT_NOTE(origin)}` });

  // ------------------------------------------------------------------ boards
  server.registerTool(
    "list_boards",
    {
      title: "List boards",
      description: "List whiteboards you can access (most recently updated first).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const p = me();
      const boards = (await listBoards(env.DB, p.userId)) as any[];
      return json(boards.map((b) => ({ boardId: b.id, title: b.title, role: b.role, owner: b.owner_name, updatedAt: new Date(b.updated_at).toISOString(), url: boardUrl(b.id) })));
    }),
  );

  server.registerTool(
    "create_board",
    {
      title: "Create board",
      description: "Create a new empty whiteboard. Returns its id and a URL to share with the user so they can watch you draw live.",
      inputSchema: z.object({ title: z.string().min(1).max(120) }),
    },
    safe(async ({ title }: { title: string }) => {
      const p = me();
      if (!hasAccess(env, await billingRow(env.DB, p.userId))) throw new ToolError(lockedMessage("owner"));
      const b = await createBoard(env.DB, p.userId, title);
      return json({ boardId: b.id, url: boardUrl(b.id), hint: "Share the url with the user, then call draw_diagram." });
    }),
  );

  server.registerTool(
    "get_board",
    {
      title: "Read board",
      description:
        "Semantic summary of a board: AI diagrams (id, kind, title, bounds, things humans added inside them), free-standing shapes with their text, connectors, and who is online. Use before editing an existing board.",
      inputSchema: z.object({ boardId: BoardRef }),
      annotations: { readOnlyHint: true },
    },
    safe(async ({ boardId }: { boardId: string }) => {
      const a = await access(boardId, "viewer");
      const board = await getBoard(env.DB, a.boardId);
      const [elements, diagrams, selections] = await Promise.all([a.room.getElements(false), a.room.listDiagrams(), a.room.getSelections()]);
      const summary = summarizeScene(elements as El[], diagrams.map((d) => ({ id: d.id, kind: d.kind, title: d.title, frameElementId: d.frameElementId })));
      return json({
        boardId: a.boardId,
        title: board?.title,
        url: boardUrl(a.boardId),
        online: selections.map((s) => s.actor.name),
        ...summary,
      });
    }),
  );

  // ------------------------------------------------------------------ diagrams
  /** Place a freshly rendered diagram (laid out at 0,0), store it and broadcast it. */
  async function commitNew(a: Access, spec: DiagramSpec, r: RenderResult, diagramId: string, placement: z.infer<typeof Placement>) {
    const w = r.bounds.maxX - r.bounds.minX;
    const h = r.bounds.maxY - r.bounds.minY;
    const scene = (await a.room.getElements(false)) as El[];
    const placed = moveRender(r, await resolvePlacement(a.room, scene, placement, w, h));
    await a.room.applyServerElements(placed.elements, a.actor, { label: spec.title ?? spec.kind, selectIds: [placed.frameId] });
    await a.room.putDiagram({
      id: diagramId,
      kind: spec.kind,
      title: spec.title ?? null,
      spec,
      frameElementId: placed.frameId,
      elementIds: placed.elements.map((e) => e.id),
    });
    return json({
      diagramId,
      frameElementId: placed.frameId,
      bounds: { x: placed.bounds.minX, y: placed.bounds.minY, width: w, height: h },
      elements: placed.elements.length,
      url: boardUrl(a.boardId),
    });
  }

  /** Re-place a re-rendered diagram at its existing frame position, removing elements it no longer has. */
  async function commitUpdate(a: Access, spec: DiagramSpec, r: RenderResult, diagramId: string) {
    const old = await a.room.getDiagram(diagramId);
    if (!old) throw new ToolError(`Diagram '${diagramId}' not found.`);
    const scene = (await a.room.getElements(false)) as El[];
    const frame = scene.find((e) => e.id === old.frameElementId);
    const placed = moveRender(r, frame ? { x: frame.x, y: frame.y } : nextFreeOrigin(scene));
    const keep = new Set(placed.elements.map((e) => e.id));
    const removed = old.elementIds.filter((id) => !keep.has(id));
    await a.room.applyServerElements(placed.elements, a.actor, { label: spec.title ?? spec.kind, selectIds: [placed.frameId] });
    if (removed.length) await a.room.deleteElements(removed, a.actor);
    await a.room.putDiagram({ id: diagramId, kind: spec.kind, title: spec.title ?? null, spec, frameElementId: placed.frameId, elementIds: [...keep] });
    return json({ diagramId, elements: placed.elements.length, removed: removed.length });
  }

  server.registerTool(
    "get_diagram",
    {
      title: "Get diagram spec",
      description: "Return the semantic spec of a diagram previously drawn with draw_diagram, so you can modify it and call update_diagram.",
      inputSchema: z.object({ boardId: BoardRef, diagramId: z.string() }),
      annotations: { readOnlyHint: true },
    },
    safe(async ({ boardId, diagramId }: { boardId: string; diagramId: string }) => {
      const a = await access(boardId, "viewer");
      const d = await a.room.getDiagram(diagramId);
      if (!d) throw new ToolError(`Diagram '${diagramId}' not found. Use get_board to list diagrams.`);
      return json({ diagramId: d.id, spec: d.spec });
    }),
  );

  // Proxy-only: the vizo-mcp stdio proxy lays diagrams out on the agent's machine and sends the
  // finished elements here, so the Worker does no layout. Hidden from direct HTTP clients.
  if (viaProxy) {
    // draw_diagram / update_diagram are listed for the proxy's agents, but the proxy handles them
    // itself (layout on the agent's machine, then put_diagram_elements); these handlers never run layout.
    server.registerTool(
      "draw_diagram",
      {
        title: "Draw diagram",
        description: `Draw a complete, auto-laid-out diagram from a semantic spec (preferred over add_shapes). Kinds: flowchart, component (architecture), class (UML), sequence (UML), state, mindmap. The diagram appears live in everyone's browser inside a titled frame.\n\n${SPEC_GUIDE}`,
        inputSchema: z.object({ boardId: BoardRef, spec: DiagramSpec, placement: Placement }),
      },
      safe(async () => {
        throw new ToolError(NEEDS_LOCAL_LAYOUT);
      }),
    );
    server.registerTool(
      "update_diagram",
      {
        title: "Update diagram",
        description:
          "Replace a diagram's spec and re-layout it in place (same frame position). Elements keep stable ids per node id, so watchers see it morph. Human edits to generated elements inside the diagram are overwritten; human-added elements are kept.",
        inputSchema: z.object({ boardId: BoardRef, diagramId: z.string(), spec: DiagramSpec }),
      },
      safe(async () => {
        throw new ToolError(NEEDS_LOCAL_LAYOUT);
      }),
    );
    server.registerTool(
      "put_diagram_elements",
      {
        title: "Store a locally rendered diagram",
        description: "Internal, used by the vizo-mcp proxy: store a diagram rendered on the client for draw_diagram/update_diagram.",
        inputSchema: z.object({
          boardId: BoardRef,
          mode: z.enum(["draw", "update"]),
          layoutVersion: z.number().int(),
          diagramId: z.string().regex(DIAGRAM_ID),
          spec: z.unknown(),
          placement: Placement,
          elements: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_RENDERED_ELEMENTS),
        }),
      },
      safe(async (args: { boardId: string; mode: "draw" | "update"; layoutVersion: number; diagramId: string; spec: unknown; placement?: z.infer<typeof Placement>; elements: Record<string, unknown>[] }) => {
        // Refuse rather than fall back: a mismatched proxy would produce layouts/ids this server can't reconcile.
        if (args.layoutVersion < MIN_LAYOUT_VERSION || args.layoutVersion > LAYOUT_VERSION) {
          const hint = args.layoutVersion < LAYOUT_VERSION ? "Your proxy is out of date" : "Your proxy is newer than this server";
          throw new ToolError(
            `Layout version mismatch: vizo-mcp renders layout v${args.layoutVersion}, but ${origin || "this server"} expects v${LAYOUT_VERSION}. ${hint}. ` +
              "Nothing was drawn. Update vizo-mcp: if your MCP config runs `npx -y vizo-mcp@latest`, restart your MCP client; otherwise change it to `vizo-mcp@latest` (plain `vizo-mcp` keeps reusing npx's cached copy).",
          );
        }
        const a = await access(args.boardId, "editor");
        const spec = parseSpec(args.spec);
        const r = checkRendered(args.elements, args.diagramId);
        const fileIds = [...new Set(r.elements.flatMap((e) => (e.type === "image" ? [String(e.fileId)] : [])))];
        if (fileIds.length) {
          const have = new Set(await a.room.hasFiles(fileIds));
          const missing = fileIds.filter((id) => !have.has(id));
          if (missing.length) throw new ToolError(`Images not on this board: ${missing.join(", ")}. Upload them with add_image.`);
        }
        if (args.mode !== "update" && (await a.room.getDiagram(args.diagramId))) throw new ToolError(`Diagram '${args.diagramId}' already exists.`);
        const res = args.mode === "update" ? await commitUpdate(a, spec, r, args.diagramId) : await commitNew(a, spec, r, args.diagramId, args.placement);
        // An older proxy renders the same layout but doesn't know newer spec options, so it ignores them silently.
        const missed = olderProxyMisses(args.layoutVersion, args.spec);
        if (missed)
          res.content.push({
            type: "text",
            text: `Note: your vizo-mcp is out of date (layout v${args.layoutVersion}; this server is v${LAYOUT_VERSION}), so ${missed}. Update it: restart your MCP client if it runs \`npx -y vizo-mcp@latest\`, otherwise switch to \`vizo-mcp@latest\`.`,
          });
        return res;
      }),
    );

    // The proxy renders SVG/PNG exports itself, from the raw scene.
    server.registerTool(
      "get_board_scene",
      {
        title: "Read the raw scene",
        description: "Internal, used by the vizo-mcp proxy for export_image: the board's elements and the images they use.",
        inputSchema: z.object({
          boardId: BoardRef,
          fileRefs: z.boolean().optional().describe("List images by id and type only; the proxy downloads them from the files route"),
        }),
        annotations: { readOnlyHint: true },
      },
      safe(async ({ boardId, fileRefs }: { boardId: string; fileRefs?: boolean }) => {
        const a = await access(boardId, "viewer");
        const [board, elements, diagrams] = await Promise.all([getBoard(env.DB, a.boardId), a.room.getElements(false), a.room.listDiagrams()]);
        const fileIds = [...new Set((elements as El[]).filter((e) => e.type === "image" && e.fileId).map((e) => e.fileId as string))];
        // vizo-mcp 0.3.1+ asks for references and downloads the bytes itself; inlining base64 here is
        // Worker CPU and memory, kept only for older proxies.
        const files = fileRefs ? await a.room.fileTypes(fileIds) : (await a.room.migrateFiles(), await imagesAsDataURLs(env, a.boardId, fileIds));
        return json({
          boardId: a.boardId,
          title: board?.title,
          elements,
          files,
          diagrams: diagrams.map((d) => ({ id: d.id, frameElementId: d.frameElementId })),
        });
      }),
    );

    // The proxy lays out image nodes itself and only needs each picture's natural size.
    server.registerTool(
      "get_image_sizes",
      {
        title: "Image sizes",
        description: "Internal, used by the vizo-mcp proxy to lay out diagram nodes with images: natural pixel size of stored images.",
        inputSchema: z.object({ boardId: BoardRef, fileIds: z.array(z.string()).max(300) }),
        annotations: { readOnlyHint: true },
      },
      safe(async ({ boardId, fileIds }: { boardId: string; fileIds: string[] }) => {
        const a = await access(boardId, "viewer");
        return json(await a.room.imageSizes(fileIds));
      }),
    );
  }

  server.registerTool(
    "delete_diagram",
    {
      title: "Delete diagram",
      description: "Delete a diagram drawn with draw_diagram (its frame and generated elements).",
      inputSchema: z.object({ boardId: BoardRef, diagramId: z.string() }),
      annotations: { destructiveHint: true },
    },
    safe(async ({ boardId, diagramId }: { boardId: string; diagramId: string }) => {
      const a = await access(boardId, "editor");
      if (!(await a.room.deleteDiagram(diagramId, a.actor))) throw new ToolError(`Diagram '${diagramId}' not found.`);
      return text(`Deleted ${diagramId}`);
    }),
  );

  // ------------------------------------------------------------------ primitives
  server.registerTool(
    "add_shapes",
    {
      title: "Add shapes",
      description:
        "Add free-form shapes: rectangle, ellipse, diamond, text, sticky (note), code (monospace block). Position with x/y, `near` an existing element, or omit both to auto-place to the right of existing content (shapes in one call are stacked vertically). Returns created element ids for connect/annotate.",
      inputSchema: z.object({
        boardId: BoardRef,
        shapes: z.array(ShapeInput).min(1).max(100),
        style: z.enum(["sketch", "clean"]).optional(),
      }),
    },
    safe(async ({ boardId, shapes, style }: { boardId: string; shapes: ShapeInput[]; style?: "sketch" | "clean" }) => {
      const a = await access(boardId, "editor");
      const scene = (await a.room.getElements(false)) as El[];
      const byId = new Map(scene.map((e) => [e.id, e]));
      const base = nextFreeOrigin(scene, 120);
      let cursorY = base.y;
      const created: El[] = [];
      const ids: string[] = [];
      for (const s of shapes) {
        if (s.id && byId.has(s.id)) throw new ToolError(`Element id '${s.id}' already exists`);
        const els = buildShape(s, (id) => byId.get(id), { x: base.x, y: cursorY }, style);
        if (s.x === undefined && !s.near) cursorY += els[0].height + 40;
        for (const e of els) byId.set(e.id, e);
        created.push(...els);
        ids.push(els[0].id);
      }
      await a.room.applyServerElements(created, a.actor, { label: "shapes", selectIds: ids });
      return json({ ids });
    }),
  );

  server.registerTool(
    "add_image",
    {
      title: "Add image",
      description:
        `Upload a raster or SVG image (${IMAGE_TYPES}, max ${MAX_IMAGE_BYTES / 1e6} MB) to a board from a url or a data: URL, and place it. ` +
        "Returns its fileId: use that as a flowchart/component node's `image` to put the picture inside a diagram. " +
        "Pass place:false to only upload it for diagram use. Position with x/y or `near`; default: natural size (longer side capped at 600), to the right of existing content. " +
        "With fileId instead, it places an image already on this board (e.g. one from get_board).",
      inputSchema: z.object({
        boardId: BoardRef,
        url: z.string().max(4096).optional().describe("http(s) URL of the image; the server downloads it"),
        dataURL: z
          .string()
          .max(MAX_DATA_URL_CHARS)
          .optional()
          .describe("data:image/...;base64,... for small images (up to 1 MB); use url for larger"),
        fileId: z.string().max(128).optional().describe("An image already on this board, to place it again"),
        place: z.boolean().optional().describe("Put it on the board (default true); false only uploads it, for diagram nodes"),
        x: z.number().optional(),
        y: z.number().optional(),
        near: Near.optional().describe("Place relative to an existing element instead of x/y"),
        width: z.number().min(4).max(8000).optional().describe("Width on the board; height follows the aspect ratio unless given"),
        height: z.number().min(4).max(8000).optional(),
      }),
    },
    safe(async (args: { boardId: string; url?: string; dataURL?: string; fileId?: string; place?: boolean; x?: number; y?: number; near?: z.infer<typeof Near>; width?: number; height?: number }) => {
      if ([args.url, args.dataURL, args.fileId].filter(Boolean).length !== 1) throw new ToolError("Give exactly one of url, dataURL or fileId.");
      const a = await access(args.boardId, "editor");
      let fileId: string;
      let info: { mimeType: string; width: number; height: number };
      if (args.fileId) {
        const [stored] = await a.room.imageSizes([args.fileId]);
        if (!stored) throw new ToolError(`Image '${args.fileId}' is not on this board. Use get_board for images' fileIds.`);
        fileId = stored.id;
        info = stored;
      } else {
        let bytes: Uint8Array;
        if (args.url) bytes = await fetchImage(args.url);
        else {
          try {
            bytes = dataURLToBytes(args.dataURL!);
          } catch {
            throw new ToolError("dataURL must look like data:image/png;base64,....");
          }
          }
        // A random id, not the SHA-1 Excalidraw would use: hashing megabytes is Worker CPU we avoid.
        // (vizo-mcp hashes on the agent's machine and uploads through the files route.)
        fileId = randomId(40);
        let meta;
        try {
          // No claimed type: agents' images must be ones we can measure, so they can sit in diagram nodes.
          meta = await putImage(env, a.boardId, fileId, bytes);
        } catch (e) {
          throw e instanceof ImageError ? new ToolError(e.message) : e;
        }
        await a.room.indexFile(a.boardId, meta);
        info = { mimeType: meta.mimeType, width: meta.width!, height: meta.height! };
      }
      const natural = { width: info.width, height: info.height };
      if (args.place === false) return json({ fileId, mimeType: info.mimeType, ...natural });

      const ratio = info.height / info.width;
      const size =
        args.width && args.height
          ? { width: args.width, height: args.height }
          : args.width
            ? { width: args.width, height: args.width * ratio }
            : args.height
              ? { width: args.height / ratio, height: args.height }
              : fitSize(info.width, info.height, DEFAULT_IMAGE_MAX_SIDE);
      const scene = (await a.room.getElements(false)) as El[];
      let at: { x: number; y: number };
      if (args.near) {
        const target = scene.find((e) => e.id === args.near!.elementId);
        if (!target) throw new ToolError(`near.elementId '${args.near.elementId}' not found`);
        at = placeNear(target, size.width, size.height, args.near.side ?? "right", args.near.gap ?? 80);
      } else at = args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : nextFreeOrigin(scene, 120);
      const el = image(`img-${randomId(10)}`, at.x, at.y, size.width, size.height, fileId);
      await a.room.applyServerElements([el], a.actor, { label: "image", selectIds: [el.id] });
      return json({ id: el.id, fileId, mimeType: info.mimeType, natural, x: el.x, y: el.y, width: el.width, height: el.height });
    }),
  );

  server.registerTool(
    "connect",
    {
      title: "Connect elements",
      description: "Draw bound arrows between existing elements (shape ids, or node ids from get_board). Arrows stay attached when people move the shapes.",
      inputSchema: z.object({ boardId: BoardRef, connections: z.array(ConnectInput).min(1).max(200), style: z.enum(["sketch", "clean"]).optional() }),
    },
    safe(async ({ boardId, connections, style }: { boardId: string; connections: z.infer<typeof ConnectInput>[]; style?: "sketch" | "clean" }) => {
      const a = await access(boardId, "editor");
      const scene = (await a.room.getElements(false)) as El[];
      const byId = new Map(scene.map((e) => [e.id, e]));
      const touched = new Map<string, El>();
      const out: El[] = [];
      const ids: string[] = [];
      for (const c of connections) {
        const from = touched.get(c.from) ?? byId.get(c.from);
        const to = touched.get(c.to) ?? byId.get(c.to);
        if (!from || !to) throw new ToolError(`Unknown element '${!from ? c.from : c.to}'`);
        const els = buildConnector(c, from, to, style);
        touched.set(from.id, from);
        touched.set(to.id, to);
        out.push(...els);
        ids.push(els[0].id);
      }
      await a.room.applyServerElements([...out, ...touched.values()], a.actor, { label: "connectors", selectIds: ids });
      return json({ ids });
    }),
  );

  server.registerTool(
    "update_elements",
    {
      title: "Update elements",
      description: "Change text, position, size or colors of existing elements. For a container shape, `text` updates its label.",
      inputSchema: z.object({
        boardId: BoardRef,
        updates: z
          .array(
            z.object({
              id: z.string(),
              text: z.string().max(4000).optional(),
              x: z.number().optional(),
              y: z.number().optional(),
              width: z.number().min(1).optional(),
              height: z.number().min(1).optional(),
              color: Color.optional().describe("Fill color"),
              strokeColor: Color.optional(),
              dashed: z.boolean().optional(),
            }),
          )
          .min(1)
          .max(200),
      }),
    },
    safe(async ({ boardId, updates }: { boardId: string; updates: any[] }) => {
      const a = await access(boardId, "editor");
      const scene = (await a.room.getElements(false)) as El[];
      const byId = new Map(scene.map((e) => [e.id, e]));
      const changed = new Map<string, El>();
      for (const u of updates) {
        const e0 = changed.get(u.id) ?? byId.get(u.id);
        if (!e0) throw new ToolError(`Unknown element '${u.id}'`);
        const e: El = { ...e0 };
        const dx = u.x !== undefined ? u.x - e.x : 0;
        const dy = u.y !== undefined ? u.y - e.y : 0;
        e.x += dx;
        e.y += dy;
        if (u.width) e.width = u.width;
        if (u.height) e.height = u.height;
        if (u.color) e.backgroundColor = PALETTE[u.color as keyof typeof PALETTE][1];
        if (u.strokeColor) e.strokeColor = PALETTE[u.strokeColor as keyof typeof PALETTE][4];
        if (u.dashed !== undefined) e.strokeStyle = u.dashed ? "dashed" : "solid";
        changed.set(e.id, e);
        const tid = e.type === "text" ? e.id : e.boundElements?.find((b) => b.type === "text")?.id;
        const t0 = tid ? (changed.get(tid) ?? byId.get(tid)) : undefined;
        if (t0 && (u.text !== undefined || dx || dy)) {
          const t: El = t0 === e ? e : { ...t0, x: t0.x + dx, y: t0.y + dy };
          if (u.text !== undefined) {
            t.text = u.text;
            t.originalText = u.text;
          }
          changed.set(t.id, t);
        }
      }
      await a.room.applyServerElements([...changed.values()], a.actor, { label: "update", selectIds: updates.map((u) => u.id) });
      return json({ updated: changed.size });
    }),
  );

  server.registerTool(
    "delete_elements",
    {
      title: "Delete elements",
      description: "Delete elements by id (bound labels are removed too).",
      inputSchema: z.object({ boardId: BoardRef, ids: z.array(z.string()).min(1).max(500) }),
      annotations: { destructiveHint: true },
    },
    safe(async ({ boardId, ids }: { boardId: string; ids: string[] }) => {
      const a = await access(boardId, "editor");
      const deleted = await a.room.deleteElements(ids, a.actor);
      return json({ deleted });
    }),
  );

  // ------------------------------------------------------------------ explaining
  server.registerTool(
    "annotate",
    {
      title: "Annotate",
      description: "Attach a sticky-note callout with a dashed pointer to an element (e.g. a diagram node) to explain it.",
      inputSchema: z.object({
        boardId: BoardRef,
        targetId: z.string().describe("Element id, e.g. a node element id from get_board/get_user_selection"),
        text: z.string().min(1).max(1000),
        side: z.enum(["right", "left", "above", "below"]).optional(),
      }),
    },
    safe(async ({ boardId, targetId, text: note, side }: { boardId: string; targetId: string; text: string; side?: "right" | "left" | "above" | "below" }) => {
      const a = await access(boardId, "editor");
      const scene = (await a.room.getElements(false)) as El[];
      const target = scene.find((e) => e.id === targetId);
      if (!target) throw new ToolError(`Unknown element '${targetId}'`);
      const t = { ...target };
      const els = buildAnnotation(t, note, side);
      await a.room.applyServerElements([...els, t], a.actor, { label: "note", selectIds: [els[0].id] });
      return json({ noteId: els[0].id });
    }),
  );

  server.registerTool(
    "highlight",
    {
      title: "Highlight",
      description:
        "Point at elements while explaining: shows your cursor and a selection outline around them in every viewer's browser and scrolls viewers there. Non-destructive. Pass an empty list to clear.",
      inputSchema: z.object({ boardId: BoardRef, elementIds: z.array(z.string()).max(200), message: z.string().max(120).optional() }),
      annotations: { readOnlyHint: true },
    },
    safe(async ({ boardId, elementIds, message }: { boardId: string; elementIds: string[]; message?: string }) => {
      const a = await access(boardId, "viewer");
      const scene = (await a.room.getElements(false)) as El[];
      const sel = scene.filter((e) => elementIds.includes(e.id));
      const b = elementBounds(sel) ?? undefined;
      await a.room.agentPresence(a.actor, sel.map((e) => e.id), b, message ?? (sel.length ? "Look here" : undefined));
      return json({ highlighted: sel.length });
    }),
  );

  server.registerTool(
    "get_user_selection",
    {
      title: "Get user selection",
      description: "What the people currently viewing the board have selected. Use when a user says 'explain this' or 'change that'.",
      inputSchema: z.object({ boardId: BoardRef }),
      annotations: { readOnlyHint: true },
    },
    safe(async ({ boardId }: { boardId: string }) => {
      const a = await access(boardId, "viewer");
      const [elements, selections] = await Promise.all([a.room.getElements(false), a.room.getSelections()]);
      return json(
        selections.map((s) => ({
          user: s.actor.name,
          selected: describeElements(elements as El[], s.selectedElementIds),
        })),
      );
    }),
  );

  // ------------------------------------------------------------------ resources & prompts
  server.registerResource(
    "board",
    new ResourceTemplate("vizo://boards/{boardId}", { list: undefined }),
    { title: "Board summary", description: "Semantic summary of a Vizo board", mimeType: "application/json" },
    async (uri: URL, vars: Record<string, string | string[]>) => {
      const a = await access(String(vars.boardId), "viewer");
      const [elements, diagrams] = await Promise.all([a.room.getElements(false), a.room.listDiagrams()]);
      const summary = summarizeScene(elements as El[], diagrams.map((d) => ({ id: d.id, kind: d.kind, title: d.title, frameElementId: d.frameElementId })));
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(summary) }] };
    },
  );

  server.registerPrompt(
    "explain-codebase",
    {
      title: "Explain a codebase visually",
      description: "Walk through a codebase or system by drawing diagrams on a Vizo board",
      argsSchema: z.object({ topic: z.string().describe("What to explain, e.g. a repo path or a feature"), boardId: z.string().optional() }),
    },
    ({ topic, boardId }: { topic: string; boardId?: string }) => ({
      messages: [{ role: "user", content: { type: "text", text: EXPLAIN_PROMPT(topic, boardId) } }],
    }),
  );

  return server;
}

async function resolvePlacement(
  room: ReturnType<typeof roomStub>,
  scene: El[],
  placement: z.infer<typeof Placement>,
  w: number,
  h: number,
): Promise<{ x: number; y: number }> {
  if (placement?.x !== undefined && placement?.y !== undefined) return { x: placement.x, y: placement.y };
  if (placement?.near) {
    let target = scene.find((e) => e.id === placement.near);
    if (!target) {
      const d = await room.getDiagram(placement.near);
      if (d) target = scene.find((e) => e.id === d.frameElementId);
    }
    if (!target) throw new ToolError(`placement.near '${placement.near}' not found`);
    const p = placeNear(target, w, h, placement.side ?? "right", 120);
    // Align top edges for left/right placement (diagrams read better that way).
    if (!placement.side || placement.side === "right" || placement.side === "left") p.y = target.y;
    else p.x = target.x;
    return p;
  }
  return nextFreeOrigin(scene);
}
