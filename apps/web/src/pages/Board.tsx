import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CaptureUpdateAction,
  Excalidraw,
  exportToSvg,
  MainMenu,
  reconcileElements,
  restoreElements,
} from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI, BinaryFiles, AppState, Collaborator, SocketId } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { api, shareTokenFromUrl, type BoardInfo, type Me } from "../lib/api";
import { BoardSocket, throttle, wsUrl, type ConnState, type Peer, type ServerMsg } from "../lib/sync";
import { ImageSync } from "../lib/images";
import { installClipboardOverrides } from "../lib/clipboard";
import { HistoryDialog, ShareDialog } from "../components/Dialogs";
import { BoardHeader } from "../components/BoardHeader";
import { ExportPngDialog } from "../components/ExportPngDialog";
import { TreePanel } from "../components/TreePanel";
import { libraryItems } from "@vizo/diagram";

/** Built-in basic + UML shapes, shown in Excalidraw's Library panel. */
const LIBRARY = { libraryItems: libraryItems() as any };

interface Toast {
  id: number;
  text: string;
  bounds?: { minX: number; minY: number; maxX: number; maxY: number };
}

const PNG_ICON = (
  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="14" height="14" rx="2" />
    <circle cx="7.5" cy="7.5" r="1.5" />
    <path d="M17 12.5 13.5 9 5 17" />
  </svg>
);

export function BoardPage({ boardId, me }: { boardId: string; me: Me | null }) {
  const [board, setBoard] = useState<BoardInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [excal, setExcal] = useState<ExcalidrawImperativeAPI | null>(null);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [role, setRole] = useState<"owner" | "editor" | "viewer">("viewer");
  const [peers, setPeers] = useState<Map<string, Peer>>(new Map());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [follow, setFollow] = useState(() => localStorage.getItem("vizo:follow") !== "0");
  // Other people's mouse pointers; agents' highlight cursors always show (they point at what they explain).
  const [showCursors, setShowCursors] = useState(() => localStorage.getItem("vizo:cursors") !== "0");
  const [dialog, setDialog] = useState<"share" | "history" | "png" | "copy-png" | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [dark, setDark] = useState(false);
  const [guestName, setGuestName] = useState(() => localStorage.getItem("vizo:name") || "");
  const [showTree, setShowTree] = useState(() => (localStorage.getItem("vizo:tree") ?? (innerWidth >= 900 ? "1" : "0")) === "1");

  const share = shareTokenFromUrl();
  const sock = useRef<BoardSocket | null>(null);
  const sentVersions = useRef(new Map<string, number>());
  const images = useRef<ImageSync | null>(null);
  const ready = useRef(false);
  const followRef = useRef(follow);
  followRef.current = follow;
  const lastSelection = useRef("");
  const dirtyForThumb = useRef(false);

  useEffect(() => {
    api<BoardInfo>(`/api/boards/${boardId}`)
      .then(setBoard)
      .catch((e) => setError(e.status === 401 ? "signin" : e.message));
  }, [boardId]);
  useEffect(() => {
    if (board) document.title = `${board.title} · Vizo`;
  }, [board?.title]);

  // On the board, a pinch should only ever zoom the drawing. Excalidraw handles pinches over the
  // canvas, but over its toolbars or our header the browser would zoom the whole page instead.
  // Pinches arrive as ctrl+wheel (Chrome, Firefox, Edge) or gesture events (Safari); cancelling
  // their default still lets Excalidraw see them. Other pages stay zoomable.
  useEffect(() => {
    const noPageZoom = (e: Event) => {
      if (e.type !== "wheel" || (e as WheelEvent).ctrlKey) e.preventDefault();
    };
    const opts = { passive: false } as const;
    for (const t of ["wheel", "gesturestart", "gesturechange", "gestureend"]) document.addEventListener(t, noPageZoom, opts);
    // Touch screens: no pinch-zoom of the page either (the canvas has its own).
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const before = meta?.content;
    if (meta) meta.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no";
    return () => {
      for (const t of ["wheel", "gesturestart", "gesturechange", "gestureend"]) document.removeEventListener(t, noPageZoom);
      if (meta && before !== undefined) meta.content = before;
    };
  }, []);

  // Copying an image copies the picture; "Copy as PNG" asks for the size first (see lib/clipboard).
  useEffect(() => {
    if (!excal || !canvasRef.current) return;
    return installClipboardOverrides(excal, canvasRef.current, {
      openCopyAsPng: () => setDialog("copy-png"),
      onError: (text) => pushToast({ text }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [excal]);

  const rename = async (title: string) => {
    const r = await api<{ title: string }>(`/api/boards/${boardId}`, { method: "PATCH", json: { title } });
    setBoard((b) => b && { ...b, title: r.title });
  };

  // ---------------------------------------------------------------- incoming
  const applyRemote = useCallback(
    (remote: any[]) => {
      if (!excal) return;
      const restored = restoreElements(remote, null);
      for (const e of restored) sentVersions.current.set(e.id, e.version);
      const local = excal.getSceneElementsIncludingDeleted() as OrderedExcalidrawElement[];
      const merged = reconcileElements(local, restored as any, excal.getAppState());
      excal.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
    },
    [excal],
  );

  const pushToast = (t: Omit<Toast, "id">) => {
    const id = Math.random();
    setToasts((ts) => [...ts.slice(-2), { ...t, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), 8000);
  };

  const jumpTo = useCallback(
    (b: Toast["bounds"]) => {
      if (!excal || !b) return;
      const inside = excal
        .getSceneElements()
        .filter((e) => e.x >= b.minX - 1 && e.y >= b.minY - 1 && e.x + e.width <= b.maxX + 1 && e.y + e.height <= b.maxY + 1);
      if (inside.length) excal.scrollToContent(inside, { fitToViewport: true, viewportZoomFactor: 0.85, animate: true, duration: 500 });
    },
    [excal],
  );

  useEffect(() => {
    if (!excal || !board) return;
    const name = me ? null : guestName || "Guest";
    const imgs = new ImageSync(boardId, (files) => excal.addFiles(files), (text) => pushToast({ text }));
    images.current = imgs;
    const onMsg = (m: ServerMsg) => {
      switch (m.type) {
        case "init": {
          setRole(m.role);
          sentVersions.current.clear();
          const els = restoreElements(m.elements, null);
          for (const e of els) sentVersions.current.set(e.id, e.version);
          if (!ready.current) {
            excal.updateScene({ elements: els, captureUpdate: CaptureUpdateAction.NEVER });
            excal.history.clear();
            if (els.some((e) => !e.isDeleted)) excal.scrollToContent(undefined, { fitToContent: true, animate: false });
          } else {
            applyRemote(m.elements); // reconnect: merge
          }
          setPeers(new Map(m.collaborators.map((c) => [c.clientId, c])));
          ready.current = true;
          imgs.want(m.elements);
          break;
        }
        case "update":
          applyRemote(m.elements);
          imgs.want(m.elements);
          if (m.actor?.kind === "agent") dirtyForThumb.current = true;
          break;
        case "join":
        case "presence":
          setPeers((p) => new Map(p).set(m.clientId, { ...p.get(m.clientId), ...m }));
          break;
        case "leave":
          setPeers((p) => {
            const n = new Map(p);
            n.delete(m.clientId);
            return n;
          });
          break;
        case "file":
          imgs.ready(m.id);
          break;
        case "focus":
          if (followRef.current) setTimeout(() => jumpTo(m.bounds), 50);
          pushToast({ text: `${m.actor} (AI): ${m.label}`, bounds: m.bounds });
          break;
        case "title":
          setBoard((b) => b && { ...b, title: m.title });
          break;
        case "error":
          console.warn("server:", m.message);
          if (m.message !== "read-only") pushToast({ text: m.message });
          break;
      }
    };
    const s = new BoardSocket(wsUrl(boardId, share, name), onMsg, (st, info) => {
      setConn(st);
      if (info) setError(info);
    });
    sock.current = s;
    return () => {
      s.close();
      imgs.close();
      sock.current = null;
      images.current = null;
      ready.current = false;
    };
  }, [excal, board, boardId, share, me, guestName, applyRemote, jumpTo]);

  // Collaborators → Excalidraw
  useEffect(() => {
    if (!excal) return;
    const map = new Map<SocketId, Collaborator>();
    for (const p of peers.values()) {
      map.set(p.clientId as SocketId, {
        id: p.clientId,
        socketId: p.clientId as SocketId,
        username: p.username,
        avatarUrl: p.avatarUrl ?? undefined,
        color: p.color,
        pointer: p.pointer && (showCursors || p.isAgent) ? { x: p.pointer.x, y: p.pointer.y, tool: p.pointer.tool ?? "pointer" } : undefined,
        button: p.button,
        selectedElementIds: p.selectedElementIds as any,
      });
    }
    excal.updateScene({ collaborators: map });
  }, [peers, excal, showCursors]);

  // ---------------------------------------------------------------- outgoing
  const flush = useMemo(
    () =>
      throttle((elements: readonly OrderedExcalidrawElement[], files: BinaryFiles) => {
        const changed = elements.filter((e) => sentVersions.current.get(e.id) !== e.version);
        if (changed.length) {
          for (const e of changed) sentVersions.current.set(e.id, e.version);
          sock.current?.send({ type: "update", elements: changed });
          dirtyForThumb.current = true;
        }
        images.current?.upload(Object.values(files));
      }, 60),
    [],
  );

  // Pointer moves only matter to other humans, so skip them when nobody else is here
  // (agents' presence entries don't count). Each message would otherwise wake the BoardRoom.
  const othersHere = useRef(false);
  othersHere.current = [...peers.values()].some((p) => !p.isAgent);
  const sendPointer = useMemo(
    () => throttle((msg: Record<string, unknown>) => sock.current?.send({ type: "presence", ...msg }), 40),
    [],
  );

  const onChange = (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
    setDark(appState.theme === "dark");
    if (!ready.current) return;
    if (role !== "viewer") flush(elements, files);
    const sel = Object.keys(appState.selectedElementIds).sort().join(",");
    if (sel !== lastSelection.current) {
      lastSelection.current = sel;
      // Sent unthrottled even when alone: get_user_selection reads it, and sharing the pointer
      // throttle let a following pointer move overwrite the selection message.
      sock.current?.send({ type: "presence", selectedElementIds: appState.selectedElementIds });
    }
  };

  // Thumbnail upload (editors only), every 30 s when changed and on leave.
  useEffect(() => {
    if (!excal || role === "viewer") return;
    const upload = async () => {
      if (!dirtyForThumb.current) return;
      dirtyForThumb.current = false;
      const elements = excal.getSceneElements();
      if (!elements.length) return;
      try {
        const svg = await exportToSvg({
          elements,
          appState: { ...excal.getAppState(), exportBackground: true, exportWithDarkMode: false },
          files: excal.getFiles(),
          exportPadding: 20,
          skipInliningFonts: true,
        } as any);
        const s = new XMLSerializer().serializeToString(svg);
        if (s.length < 400_000) await api(`/api/boards/${boardId}/thumbnail`, { method: "PUT", body: s, headers: { "Content-Type": "image/svg+xml" } });
      } catch (e) {
        console.warn("thumbnail failed", e);
      }
    };
    const t = setInterval(upload, 30_000);
    const vis = () => document.visibilityState === "hidden" && upload();
    document.addEventListener("visibilitychange", vis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
      upload();
    };
  }, [excal, role, boardId]);

  const toggleTree = (on: boolean) => {
    setShowTree(on);
    localStorage.setItem("vizo:tree", on ? "1" : "0");
  };
  // The canvas changes width when the panel opens or closes.
  useEffect(() => {
    excal?.refresh();
  }, [showTree, excal]);

  // ---------------------------------------------------------------- render
  if (error === "signin")
    return (
      <div className="center-page">
        <p>Sign in to open this board.</p>
        <a className="btn primary" href={`/app/login?next=${encodeURIComponent(location.pathname + location.search)}`}>
          Sign in
        </a>
      </div>
    );
  if (error)
    return (
      <div className="center-page">
        <p>{error}</p>
        <a className="btn" href="/app">
          Back to boards
        </a>
      </div>
    );

  return (
    <div className="board-page">
      <BoardHeader
        title={board?.title ?? ""}
        dark={dark}
        canRename={!!board && role !== "viewer"}
        onRename={rename}
        signedIn={!!me}
        conn={conn}
        peers={[...peers.values()]}
        showTree={showTree}
        onToggleTree={() => toggleTree(!showTree)}
        onHistory={() => setDialog("history")}
        onShare={role === "owner" || board?.role === "owner" ? () => setDialog("share") : null}
      />
      <div className="board-body">
      {showTree && excal && <TreePanel excal={excal} readOnly={role === "viewer"} onClose={() => toggleTree(false)} />}
      <div className="board-canvas" ref={canvasRef}>
      <Excalidraw
        excalidrawAPI={(a) => {
          setExcal(a);
          (window as any).__excalidraw = a; // handy for debugging / automated QA
        }}
        initialData={LIBRARY}
        onChange={onChange}
        onPointerUpdate={({ pointer, button }) => othersHere.current && sendPointer({ pointer, button })}
        isCollaborating
        viewModeEnabled={role === "viewer"}
        name={board?.title}
        UIOptions={{ canvasActions: { loadScene: false } }}
      >
        <MainMenu>
          <MainMenu.Item
            onSelect={() => {
              setFollow(!follow);
              localStorage.setItem("vizo:follow", follow ? "0" : "1");
            }}
          >
            {follow ? "✓ " : ""}Follow AI drawing
          </MainMenu.Item>
          <MainMenu.Item
            onSelect={() => {
              setShowCursors(!showCursors);
              localStorage.setItem("vizo:cursors", showCursors ? "0" : "1");
            }}
          >
            {showCursors ? "✓ " : ""}Show others' cursors
          </MainMenu.Item>
          {!me && (
            <MainMenu.Item
              onSelect={() => {
                const n = prompt("Your display name", guestName || "Guest");
                if (n) {
                  localStorage.setItem("vizo:name", n);
                  setGuestName(n);
                }
              }}
            >
              Set display name…
            </MainMenu.Item>
          )}
          <MainMenu.Separator />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.Item onSelect={() => setDialog("png")} icon={PNG_ICON}>
            Export PNG…
          </MainMenu.Item>
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      </Excalidraw>
      </div>
      </div>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <span>{t.bounds ? "✨" : "⚠️"} {t.text}</span>
            {t.bounds && (
              <button className="link" onClick={() => jumpTo(t.bounds)}>
                Jump
              </button>
            )}
          </div>
        ))}
      </div>
      {board?.locked ? (
        <div className="badge-readonly">
          {board.role === "owner" ? (
            <>
              Read-only: your trial or subscription has ended. <a href="/app/settings#plan">Subscribe</a>
            </>
          ) : (
            "Read-only: the owner's subscription has ended"
          )}
        </div>
      ) : (
        role === "viewer" && <div className="badge-readonly">View only</div>
      )}

      {dialog === "share" && <ShareDialog boardId={boardId} onClose={() => setDialog(null)} />}
      {(dialog === "png" || dialog === "copy-png") && excal && (
        <ExportPngDialog excal={excal} title={board?.title ?? "board"} mode={dialog === "copy-png" ? "copy" : "export"} onClose={() => setDialog(null)} />
      )}
      {dialog === "history" && <HistoryDialog boardId={boardId} canRestore={role !== "viewer"} onClose={() => setDialog(null)} />}
    </div>
  );
}
