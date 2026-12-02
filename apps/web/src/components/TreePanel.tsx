import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { CaptureUpdateAction, sceneCoordsToViewportCoords } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { buildTree, hitPoint, moveNode, walkTree, type DropPosition, type El, type TreeNode } from "@vizo/diagram";
import { throttle } from "../lib/sync";

const ICON: Record<string, string> = {
  frame: "▢",
  group: "⧉",
  rectangle: "□",
  ellipse: "○",
  diamond: "◇",
  arrow: "→",
  line: "╱",
  freedraw: "✎",
  text: "T",
  image: "▣",
};
const iconOf = (n: TreeNode) => (n.kind === "element" ? ICON[n.type] ?? "•" : ICON[n.kind]);

/** Version-sum key: changes whenever any element is added, removed or edited. */
const sceneKey = (els: readonly { version: number }[]) => {
  let v = els.length;
  for (const e of els) v += e.version;
  return v;
};

/** Left-hand outline of the board: frames → groups → elements, topmost first. */
export function TreePanel({ excal, readOnly, onClose }: { excal: ExcalidrawImperativeAPI; readOnly: boolean; onClose: () => void }) {
  const [elements, setElements] = useState<readonly El[]>(() => excal.getSceneElements() as any);
  const [selection, setSelection] = useState<{ els: Record<string, true>; groups: Record<string, true> }>({ els: {}, groups: {} });
  const [dark, setDark] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [drop, setDrop] = useState<{ key: string; pos: DropPosition } | null>(null);
  const dragged = useRef<TreeNode | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Subscribe to scene changes; rebuild at most every 150 ms and only when something changed.
  useEffect(() => {
    let lastKey = -1;
    let lastSel = "";
    const update = throttle(() => {
      const els = excal.getSceneElements();
      const k = sceneKey(els);
      if (k !== lastKey) {
        lastKey = k;
        setElements(els as any);
      }
      const st = excal.getAppState();
      const sel = Object.keys(st.selectedElementIds).sort().join() + "|" + Object.keys(st.selectedGroupIds ?? {}).sort().join();
      if (sel !== lastSel) {
        lastSel = sel;
        setSelection({ els: { ...(st.selectedElementIds as any) }, groups: { ...(st.selectedGroupIds as any) } });
      }
      setDark(st.theme === "dark");
    }, 150);
    update();
    return excal.onChange(() => update());
  }, [excal]);

  const tree = useMemo(() => buildTree(elements), [elements]);
  const isSelected = (n: TreeNode) =>
    n.kind === "group" ? !!selection.groups[n.groupId] : !!selection.els[n.elementId];

  // Reveal canvas selections: expand their ancestors, then scroll the first one into view.
  useEffect(() => {
    const open: string[] = [];
    walkTree(tree, (n, anc) => {
      // A selected group/frame stays collapsed: only reveal nodes whose ancestors aren't selected themselves.
      if (isSelected(n) && !anc.some(isSelected)) open.push(...anc.map((a) => a.key));
    });
    if (open.length) setExpanded((s) => (open.every((k) => s.has(k)) ? s : new Set([...s, ...open])));
    requestAnimationFrame(() => listRef.current?.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" }));
    // Only on selection changes, so collapsing a node by hand isn't undone by the next edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection]);

  const sceneEls = (n: TreeNode) => {
    const want = new Set(n.elementIds);
    return excal.getSceneElements().filter((e) => want.has(e.id));
  };

  const select = (n: TreeNode) => {
    if (readOnly) {
      excal.scrollToContent(sceneEls(n), { animate: true });
      return;
    }
    const ids = n.kind === "group" ? n.elementIds : [n.elementId];
    // Selecting inside a group means "editing" the group that directly contains the node.
    const editingGroupId = n.parent.groupPath.at(-1) ?? null;
    excal.updateScene({
      appState: {
        selectedElementIds: Object.fromEntries(ids.map((id) => [id, true])) as any,
        selectedGroupIds: n.kind === "group" ? { [n.groupId]: true } : {},
        editingGroupId,
      },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  };

  // Right-click: open Excalidraw's own context menu for the node at the mouse pointer, as if its shape had
  // been right-clicked. Excalidraw only builds the element menu for what's under the pointer, so (all within
  // one frame, before anything paints): select the node, scroll a point that hits it on screen if it isn't,
  // send the canvas a contextmenu event there, then move the menu to the pointer and restore the scroll.
  const openContextMenu = (e: MouseEvent, n: TreeNode) => {
    e.preventDefault();
    if (readOnly) return;
    const pointer = { x: e.clientX, y: e.clientY };
    const id = n.kind === "group" ? n.elementIds[0] : n.elementId;
    const el = excal.getSceneElements().find((x) => x.id === id);
    const canvas = document.querySelector<HTMLCanvasElement>(".excalidraw__canvas.interactive");
    const host = document.querySelector<HTMLElement>(".board-canvas");
    if (!el || !canvas || !host) return;
    requestAnimationFrame(() => {
      flushSync(() => select(n));
      const st = excal.getAppState();
      const zoom = st.zoom.value;
      const hit = hitPoint(el as any);
      const at = () => sceneCoordsToViewportCoords({ sceneX: hit.x, sceneY: hit.y }, excal.getAppState());
      const r = canvas.getBoundingClientRect();
      const onScreen = ({ x, y }: { x: number; y: number }) => x > r.left + 8 && x < r.right - 8 && y > r.top + 8 && y < r.bottom - 8;
      let scrolled = false;
      if (!onScreen(at())) {
        flushSync(() => excal.updateScene({ appState: { scrollX: st.width / 2 / zoom - hit.x, scrollY: st.height / 2 / zoom - hit.y } }));
        scrolled = true;
      }
      const p = at();
      flushSync(() => canvas.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 2 })));
      const menu = excal.getAppState().contextMenu;
      // When the panel overlays a phone-width canvas it would cover the menu: leave the menu by the shape there.
      const overlay = getComputedStyle(listRef.current!.parentElement!).position === "absolute";
      if (!menu || overlay) return;
      // The menu lives inside the canvas, which clips it; let it spill over the panel while it's open.
      host.classList.add("menu-from-layers");
      const off = excal.onChange((_els, app) => {
        if (app.contextMenu) return;
        host.classList.remove("menu-from-layers");
        off();
      });
      flushSync(() =>
        excal.updateScene({
          appState: {
            contextMenu: { ...menu, top: pointer.y - st.offsetTop, left: pointer.x - st.offsetLeft },
            scrollX: scrolled ? st.scrollX : excal.getAppState().scrollX,
            scrollY: scrolled ? st.scrollY : excal.getAppState().scrollY,
          },
        }),
      );
    });
  };

  const zoomTo = (n: TreeNode) =>
    excal.scrollToContent(sceneEls(n), { fitToViewport: true, viewportZoomFactor: 0.7, animate: true, duration: 400 });

  // ------------------------------------------------------------ drag and drop
  const zone = (e: DragEvent, n: TreeNode): DropPosition => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const f = (e.clientY - r.top) / r.height;
    if (n.kind === "element") return f < 0.5 ? "before" : "after";
    return f < 0.25 ? "before" : f > 0.75 ? "after" : "inside";
  };
  const onDragOver = (e: DragEvent, n: TreeNode) => {
    const d = dragged.current;
    if (!d) return;
    const pos = zone(e, n);
    if (!moveNode(excal.getSceneElementsIncludingDeleted() as any, d, n, pos)) {
      if (drop) setDrop(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (drop?.key !== n.key || drop.pos !== pos) setDrop({ key: n.key, pos });
  };
  const onDrop = (e: DragEvent, n: TreeNode) => {
    e.preventDefault();
    const d = dragged.current;
    const pos = zone(e, n);
    dragged.current = null;
    setDrop(null);
    if (!d) return;
    const next = moveNode(excal.getSceneElementsIncludingDeleted() as any, d, n, pos);
    if (!next) return;
    excal.updateScene({ elements: next as any, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    if (pos === "inside") setExpanded((s) => new Set(s).add(n.key));
  };

  const toggle = (key: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      n.has(key) ? n.delete(key) : n.add(key);
      return n;
    });

  const rows: ReactElement[] = [];
  const render = (nodes: TreeNode[], depth: number) => {
    for (const n of nodes) {
      const container = n.kind !== "element";
      const open = container && expanded.has(n.key);
      const cls = ["tree-row", isSelected(n) && "selected", drop?.key === n.key && `drop-${drop.pos}`].filter(Boolean).join(" ");
      rows.push(
        <div
          key={`${n.key}@${depth}`}
          className={cls}
          style={{ paddingLeft: 8 + depth * 14 }}
          draggable={!readOnly}
          onDragStart={(e) => {
            dragged.current = n;
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", n.key);
          }}
          onDragEnd={() => {
            dragged.current = null;
            setDrop(null);
          }}
          onDragOver={(e) => onDragOver(e, n)}
          onDrop={(e) => onDrop(e, n)}
          onClick={() => select(n)}
          onDoubleClick={() => zoomTo(n)}
          onContextMenu={(e) => openContextMenu(e, n)}
          title={n.label}
        >
          <span
            className={`tree-twisty${container ? "" : " leaf"}`}
            onClick={(e) => {
              e.stopPropagation();
              if (container) toggle(n.key);
            }}
          >
            {container ? (open ? "▾" : "▸") : ""}
          </span>
          <span className="tree-icon">{iconOf(n)}</span>
          <span className="tree-label">{n.label}</span>
        </div>,
      );
      if (open) render(n.children, depth + 1);
    }
  };
  render(tree, 0);

  return (
    <aside className={`tree-panel${dark ? " dark" : ""}`}>
      <div className="tree-header">
        <span>Layers</span>
        <button className="tree-close" onClick={onClose} title="Hide layers">
          ×
        </button>
      </div>
      <div className="tree-list" ref={listRef}>
        {rows.length ? rows : <div className="tree-empty">Nothing on this board yet.</div>}
      </div>
      {!readOnly && rows.length > 0 && <div className="tree-hint">Drag to reorder or move into frames and groups. Double-click to zoom.</div>}
    </aside>
  );
}
