import { useEffect, useRef, useState } from "react";
import { navigate } from "../lib/api";
import type { ConnState, Peer } from "../lib/sync";

const MAX_AVATARS = 4;
const initials = (name = "?") =>
  name
    .replace(/\(AI\)/, "")
    .trim()
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase() || "?";

const LAYERS_ICON = (
  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <path d="M10 3 2.5 7 10 11l7.5-4L10 3Z" />
    <path d="m2.5 10.5 7.5 4 7.5-4M2.5 14 10 18l7.5-4" />
  </svg>
);
const HISTORY_ICON = (
  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 10a7 7 0 1 0 2.1-5" />
    <path d="M3 3v4h4M10 6v4l3 2" />
  </svg>
);

interface Props {
  title: string;
  dark: boolean;
  canRename: boolean;
  onRename: (title: string) => Promise<void>;
  signedIn: boolean;
  conn: ConnState;
  peers: Peer[];
  showTree: boolean;
  onToggleTree: () => void;
  onHistory: () => void;
  onShare: (() => void) | null;
}

/** Vizo's bar above the canvas: board name (click to rename), who's here, and the board's own controls. */
export function BoardHeader(p: Props) {
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!more) return;
    const close = (e: PointerEvent) => !moreRef.current?.contains(e.target as Node) && setMore(false);
    addEventListener("pointerdown", close);
    return () => removeEventListener("pointerdown", close);
  }, [more]);
  const pick = (f: () => void) => () => {
    setMore(false);
    f();
  };
  const live = p.conn === "open" ? "Live" : p.conn === "connecting" ? "Connecting…" : "Offline, reconnecting…";

  return (
    <header className={`board-header${p.dark ? " dark" : ""}`}>
      {p.signedIn && (
        <a
          className="bh-back"
          href="/app"
          onClick={(e) => {
            e.preventDefault();
            navigate("/app");
          }}
          title="All boards"
        >
          ‹<span className="bh-wide">Boards</span>
        </a>
      )}
      <BoardTitle title={p.title} canRename={p.canRename} onRename={p.onRename} />

      <div className="bh-right">
        <span className={`conn ${p.conn}`} title={live} />
        <div className="bh-people bh-wide">
          {p.peers.slice(0, MAX_AVATARS).map((x) => (
            <span
              key={x.clientId}
              className={`bh-avatar${x.isAgent ? " agent" : ""}`}
              style={{ borderColor: x.color?.stroke }}
              title={x.username ?? "Guest"}
            >
              {x.avatarUrl ? <img src={x.avatarUrl} alt="" referrerPolicy="no-referrer" /> : initials(x.username)}
            </span>
          ))}
          {p.peers.length > MAX_AVATARS && (
            <span className="bh-avatar more" title={p.peers.slice(MAX_AVATARS).map((x) => x.username ?? "Guest").join(", ")}>
              +{p.peers.length - MAX_AVATARS}
            </span>
          )}
        </div>
        <button className={`bh-icon bh-wide${p.showTree ? " on" : ""}`} onClick={p.onToggleTree} title={p.showTree ? "Hide layers" : "Show layers"} aria-pressed={p.showTree}>
          {LAYERS_ICON}
        </button>
        <button className="bh-icon bh-wide" onClick={p.onHistory} title="History">
          {HISTORY_ICON}
        </button>
        {p.onShare && (
          <button className="btn primary small bh-wide" onClick={p.onShare}>
            Share
          </button>
        )}
        {/* Phones: Layers, History and Share move into this menu. */}
        <div className="bh-more bh-narrow" ref={moreRef}>
          <button className="bh-icon" onClick={() => setMore(!more)} title="More" aria-expanded={more}>
            ⋯
          </button>
          {more && (
            <div className="bh-menu" role="menu">
              {p.peers.length > 0 && <div className="bh-menu-note">{p.peers.length} other{p.peers.length > 1 ? "s" : ""} here</div>}
              <button role="menuitem" onClick={pick(p.onToggleTree)}>
                {LAYERS_ICON} {p.showTree ? "Hide layers" : "Layers"}
              </button>
              <button role="menuitem" onClick={pick(p.onHistory)}>
                {HISTORY_ICON} History
              </button>
              {p.onShare && (
                <button role="menuitem" onClick={pick(p.onShare)}>
                  Share…
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

/** The board name; editors click it to rename (Enter or clicking away saves, Esc cancels). */
function BoardTitle({ title, canRename, onRename }: Pick<Props, "title" | "canRename" | "onRename">) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    if (draft !== null) input.current?.select();
    // Only when editing starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft === null]);

  if (!canRename) return <h1 className="bh-title" title={title}>{title}</h1>;
  if (draft === null)
    return (
      <button
        className="bh-title editable"
        onClick={() => {
          cancelled.current = false;
          setError(null);
          setDraft(title);
        }}
        title="Rename board"
      >
        <span>{title}</span>
        <span className="bh-pencil" aria-hidden>
          ✎
        </span>
      </button>
    );

  const save = async () => {
    const t = draft.trim();
    if (cancelled.current || !t || t === title) return setDraft(null);
    setSaving(true);
    try {
      await onRename(t);
      setDraft(null);
    } catch (e) {
      setError(`Couldn't rename: ${e instanceof Error ? e.message : e}`);
      setTimeout(() => input.current?.focus());
    } finally {
      setSaving(false);
    }
  };
  return (
    <input
      ref={input}
      className={`bh-title-input${error ? " invalid" : ""}`}
      title={error ?? undefined}
      value={draft}
      maxLength={120}
      disabled={saving}
      aria-label="Board name"
      size={Math.max(8, Math.min(40, draft.length + 1))}
      onChange={(e) => {
        setError(null);
        setDraft(e.target.value);
      }}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          cancelled.current = true;
          setDraft(null);
        }
        e.stopPropagation(); // keep Excalidraw's shortcuts out of the text box
      }}
    />
  );
}
