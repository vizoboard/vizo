#!/usr/bin/env node
/**
 * vizo-mcp — stdio ⇄ Streamable HTTP proxy for a Vizo server.
 *
 *   npx vizo-mcp --url https://vizo.example.com --token vz_xxx
 *
 * Env fallbacks: VIZO_URL, VIZO_TOKEN.
 *
 * draw_diagram / update_diagram are laid out here, on the agent's machine, and only the finished
 * elements are sent to the server (put_diagram_elements). The server refuses them if its
 * LAYOUT_VERSION differs from ours; there is no fallback to server-side layout.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { LAYOUT_VERSION, parseSpec, randomId, renderDiagram, specImageIds, SpecError } from "@vizo/diagram";
import { EXPORT_TOOL, ExportError, exportImage, type ExportArgs, type Scene } from "./export";

/** Must match PROXY_HEADER in apps/worker/src/mcp/server.ts. */
const PROXY_HEADER = "X-Vizo-Proxy";
const PUT_TOOL = "put_diagram_elements";
/** Proxy-only server tool that returns the raw scene for export_image. */
const SCENE_TOOL = "get_board_scene";
/** Proxy-only server tool: natural sizes of stored images, for laying out image nodes here. */
const SIZES_TOOL = "get_image_sizes";
const HIDDEN = new Set([PUT_TOOL, SCENE_TOOL, SIZES_TOOL]);
/**
 * add_image also takes a local file `path` here. The proxy PUTs the bytes to the board's files route
 * (with its API token) and then calls add_image with the file's id, since an MCP request is capped at 4 MiB.
 */
const IMAGE_TOOL = "add_image";
/** Must match MAX_IMAGE_BYTES in apps/worker/src/files.ts. */
const MAX_IMAGE_BYTES = 20_000_000;
const LOCAL_TOOLS = new Set(["draw_diagram", "update_diagram"]);

const toolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
}

const log = (...a: unknown[]) => console.error("[vizo-mcp]", ...a);

async function main() {
  const base = (arg("url") ?? process.env.VIZO_URL ?? "").replace(/\/$/, "");
  const token = arg("token") ?? process.env.VIZO_TOKEN;
  if (!base || !token) {
    log("usage: vizo-mcp --url <https://your-vizo-host> --token <vz_…>   (or VIZO_URL / VIZO_TOKEN)");
    log("Create a token at <url>/app/settings.");
    process.exit(2);
  }
  const endpoint = new URL(base.endsWith("/mcp") ? base : `${base}/mcp`);
  /** The web app's origin (and path prefix, if any), for the files route. */
  const site = base.replace(/\/mcp$/, "");

  const upstream = new Client({ name: "vizo-mcp-proxy", version: "0.3.2" });
  await upstream.connect(
    new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}`, [PROXY_HEADER]: String(LAYOUT_VERSION) } } }),
  );
  const caps = upstream.getServerCapabilities() ?? {};
  log(`connected to ${endpoint.href} (local layout v${LAYOUT_VERSION})`);

  const server = new Server(
    { name: "vizo", version: "0.3.2" },
    {
      capabilities: {
        tools: caps.tools ? {} : undefined,
        resources: caps.resources ? {} : undefined,
        prompts: caps.prompts ? {} : undefined,
      },
      instructions: `${upstream.getInstructions() ?? ""}\n\nThis local proxy also has export_image: save a board or some of its diagrams as PNG/SVG on this machine (e.g. for docs or a PR), and look at the returned preview to check your drawing.`.trim(),
    },
  );

  if (caps.tools) {
    let serverSupportsLocal: boolean | undefined;
    let serverSupportsExport = false;
    server.setRequestHandler(ListToolsRequestSchema, async (req) => {
      const r = await upstream.listTools(req.params);
      if (r.tools.some((t) => t.name === PUT_TOOL)) serverSupportsLocal = true;
      serverSupportsExport = r.tools.some((t) => t.name === SCENE_TOOL);
      const tools = r.tools.filter((t) => !HIDDEN.has(t.name)).map((t) => (t.name === IMAGE_TOOL ? withPath(t) : t));
      // export_image renders here, so it's only offered when the server can hand over the scene.
      return { ...r, tools: serverSupportsExport && !r.nextCursor ? [...tools, EXPORT_TOOL as any] : tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args = {} } = req.params;
      if (name === EXPORT_TOOL.name) return exportLocally(args as unknown as ExportArgs) as any;
      // Images are read, downloaded or decoded here and uploaded over HTTP, so the server only stores bytes.
      if (name === IMAGE_TOOL && (args.path || args.url || args.dataURL) && !args.fileId) {
        const { path, url, dataURL, ...rest } = args;
        if ([path, url, dataURL].filter(Boolean).length !== 1) return toolError("Give exactly one of path, url, dataURL or fileId.");
        try {
          const image = path ? readLocalImage(String(path)) : url ? await downloadImage(String(url)) : decodeDataURL(String(dataURL));
          const fileId = await uploadImage(String(args.boardId ?? ""), image);
          return upstream.callTool({ ...req.params, arguments: { ...rest, fileId } }) as any;
        } catch (e) {
          return toolError(e instanceof Error ? e.message : String(e));
        }
      }
      if (!LOCAL_TOOLS.has(name)) return upstream.callTool(req.params) as any;
      serverSupportsLocal ??= (await upstream.listTools()).tools.some((t) => t.name === PUT_TOOL);
      if (!serverSupportsLocal) {
        return toolError(
          `This Vizo server (${base}) does not accept locally rendered diagrams (no ${PUT_TOOL}); it is older than this vizo-mcp (layout v${LAYOUT_VERSION}). ` +
            "Nothing was drawn. Update the server, or use a vizo-mcp version matching it.",
        );
      }
      return renderLocally(name, args) as any;
    });
  }
  if (caps.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, (req) => upstream.listResources(req.params));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (req) => upstream.listResourceTemplates(req.params));
    server.setRequestHandler(ReadResourceRequestSchema, (req) => upstream.readResource(req.params));
  }
  if (caps.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, (req) => upstream.listPrompts(req.params));
    server.setRequestHandler(GetPromptRequestSchema, (req) => upstream.getPrompt(req.params));
  }

  /** Upload an image to a board's files route; returns its file id (SHA-1 of the bytes, as Excalidraw names files). */
  async function uploadImage(boardRef: string, image: { bytes: Buffer; type: string }): Promise<string> {
    const boardId = boardIdOf(boardRef);
    const fileId = createHash("sha1").update(image.bytes).digest("hex");
    const res = await fetch(`${site}/api/boards/${encodeURIComponent(boardId)}/files/${fileId}`, {
      method: "PUT",
      body: image.bytes,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": image.type },
    });
    if (!res.ok) {
      const msg = await res.json().then((j: any) => j.error as string).catch(() => res.statusText);
      throw new Error(res.status === 404 ? `Board '${boardId}' not found or you have no access. Use list_boards.` : msg);
    }
    return fileId;
  }

  /** Download a board's images from the files route (a few at a time), as data URLs for the renderer. */
  async function downloadImages(boardRef: string, files: { id: string; mimeType: string }[]) {
    const boardId = boardIdOf(boardRef);
    const out: { id: string; mimeType: string; dataURL: string }[] = [];
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const f = files[next++];
        const res = await fetch(`${site}/api/boards/${encodeURIComponent(boardId)}/files/${encodeURIComponent(f.id)}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) {
          log(`image ${f.id}: HTTP ${res.status}`);
          continue;
        }
        const type = res.headers.get("content-type") || f.mimeType;
        out.push({ id: f.id, mimeType: type, dataURL: `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}` });
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker));
    return out;
  }

  /** Lay a diagram out locally, then hand the finished elements to the server. */
  async function renderLocally(name: string, args: Record<string, unknown>) {
    let spec;
    try {
      spec = parseSpec(args.spec);
    } catch (e) {
      if (e instanceof SpecError) return toolError(e.message);
      throw e;
    }
    const drawing = name === "draw_diagram";
    const diagramId = drawing ? `d-${randomId(8)}` : String(args.diagramId ?? "");
    if (!diagramId) return toolError("diagramId is required");
    const imageIds = specImageIds(spec);
    let images: Record<string, { width: number; height: number }> = {};
    if (imageIds.length) {
      const res = (await upstream.callTool({ name: SIZES_TOOL, arguments: { boardId: args.boardId, fileIds: imageIds } })) as { content: { type: string; text?: string }[]; isError?: boolean };
      const body = res.content?.find((c) => c.type === "text")?.text ?? "";
      if (res.isError) return toolError(body || "Couldn't read the board's images.");
      images = Object.fromEntries((JSON.parse(body) as { id: string; width: number; height: number }[]).map((f) => [f.id, { width: f.width, height: f.height }]));
    }
    let r;
    try {
      r = await renderDiagram(spec, { diagramId, images });
    } catch (e) {
      if (e instanceof SpecError) return toolError(e.message);
      throw e;
    }
    return upstream.callTool({
      name: PUT_TOOL,
      arguments: {
        boardId: args.boardId,
        mode: drawing ? "draw" : "update",
        layoutVersion: LAYOUT_VERSION,
        diagramId,
        spec,
        placement: args.placement,
        elements: r.elements,
      },
    });
  }

  /** Fetch the raw scene from the server, then render the image on this machine. */
  async function exportLocally(args: ExportArgs) {
    if (!args?.boardId) return toolError("boardId is required");
    const r = (await upstream.callTool({ name: SCENE_TOOL, arguments: { boardId: args.boardId, fileRefs: true } })) as { content: { type: string; text?: string }[]; isError?: boolean };
    const body = r.content?.find((c) => c.type === "text")?.text ?? "";
    if (r.isError) return toolError(body || "Couldn't read the board.");
    try {
      const scene = JSON.parse(body) as Scene;
      // Images come as references (a server from before 0.3.1 still inlines them as data URLs).
      const refs = scene.files.filter((f) => !f.dataURL);
      if (refs.length) scene.files = [...scene.files.filter((f) => f.dataURL), ...(await downloadImages(args.boardId, refs))];
      return await exportImage(scene, args);
    } catch (e) {
      if (e instanceof ExportError) return toolError(e.message);
      log("export failed:", e);
      return toolError(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  await server.connect(new StdioServerTransport());
  const shutdown = async () => {
    await Promise.allSettled([server.close(), upstream.close()]);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
}

/** add_image's schema plus `path`, which only this proxy understands. */
function withPath(t: any) {
  const schema = t.inputSchema ?? { type: "object", properties: {} };
  return {
    ...t,
    description: `${t.description ?? ""} Here you can also pass a local file \`path\`, and url, path and dataURL images can be up to ${MAX_IMAGE_BYTES / 1e6} MB (this proxy uploads them).`,
    inputSchema: {
      ...schema,
      properties: { path: { type: "string", description: "Image file on this machine (absolute, or relative to the working directory); use instead of url/dataURL/fileId" }, ...schema.properties },
    },
  };
}

const boardIdOf = (ref: string) => {
  const id = ref.match(/\/b\/([A-Za-z0-9_-]+)/)?.[1] ?? ref.trim();
  if (!id) throw new Error("boardId is required");
  return id;
};
const tooLarge = (size: number) => `Image too large (${(size / 1e6).toFixed(1)} MB; max ${MAX_IMAGE_BYTES / 1e6} MB). Use a smaller or more compressed image.`;

/** A local image file. */
function readLocalImage(path: string): { bytes: Buffer; type: string } {
  const full = resolve(path);
  let size: number;
  try {
    size = statSync(full).size;
  } catch {
    throw new Error(`No such file: ${full}`);
  }
  if (size > MAX_IMAGE_BYTES) throw new Error(tooLarge(size));
  return { bytes: readFileSync(full), type: MIME[full.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream" };
}

/** An image from the web, downloaded here rather than by the server. */
async function downloadImage(raw: string): Promise<{ bytes: Buffer; type: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`url '${raw}' is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("url must be http(s)");
  const res = await fetch(url, { headers: { accept: "image/*", "user-agent": "Mozilla/5.0 (compatible; vizo-mcp)" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok || !res.body) throw new Error(`Couldn't fetch ${url.href}: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) throw new Error(tooLarge(declared));
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new Error(tooLarge(size));
    parts.push(Buffer.from(chunk));
  }
  return { bytes: Buffer.concat(parts), type: res.headers.get("content-type") ?? "application/octet-stream" };
}

function decodeDataURL(dataURL: string): { bytes: Buffer; type: string } {
  const m = dataURL.match(/^data:([^;,]*)(;base64)?,/);
  if (!m) throw new Error("dataURL must look like data:image/png;base64,....");
  const body = dataURL.slice(m[0].length);
  const bytes = m[2] ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body));
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(tooLarge(bytes.length));
  return { bytes, type: m[1] || "application/octet-stream" };
}

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml" };

/** An error's message plus its causes: Node's fetch only says "fetch failed" and keeps the reason in `cause`. */
function describe(e: unknown): string {
  const parts: string[] = [];
  for (let c: unknown = e; c && parts.length < 5; c = (c as { cause?: unknown }).cause) {
    const err = c as { message?: string; code?: string };
    parts.push([err.code, err.message ?? String(c)].filter(Boolean).join(" "));
  }
  return parts.join(" <- ");
}

main().catch((e) => {
  log(describe(e));
  process.exit(1);
});
