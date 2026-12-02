import { useEffect, useState, type ReactNode } from "react";
import { api, fmtTime } from "../lib/api";

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-field">
      <input readOnly value={value} onFocus={(e) => e.target.select()} />
      <button
        className="btn small"
        onClick={() => {
          navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

interface Share {
  token: string;
  role: "viewer" | "editor";
  created_at: number;
}

export function ShareDialog({ boardId, onClose }: { boardId: string; onClose: () => void }) {
  const [links, setLinks] = useState<Share[]>([]);
  const load = () => api<Share[]>(`/api/boards/${boardId}/shares`).then(setLinks);
  useEffect(() => {
    load();
  }, [boardId]);
  const create = async (role: Share["role"]) => {
    await api(`/api/boards/${boardId}/shares`, { method: "POST", json: { role } });
    load();
  };
  const revoke = async (token: string) => {
    await api(`/api/boards/${boardId}/shares/${token}`, { method: "DELETE" });
    load();
  };
  const url = (t: string) => `${location.origin}/app/b/${boardId}?share=${t}`;
  return (
    <Modal title="Share board" onClose={onClose}>
      <p className="muted">Anyone with a link can open this board without signing in.</p>
      <div className="row gap">
        <button className="btn" onClick={() => create("viewer")}>
          + View-only link
        </button>
        <button className="btn" onClick={() => create("editor")}>
          + Edit link
        </button>
      </div>
      <div className="list">
        {links.length === 0 && <p className="muted">No active links.</p>}
        {links.map((l) => (
          <div key={l.token} className="list-item">
            <span className={`pill ${l.role}`}>{l.role === "editor" ? "Can edit" : "Can view"}</span>
            <CopyField value={url(l.token)} />
            <button className="btn small danger" onClick={() => revoke(l.token)}>
              Revoke
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

interface Snapshot {
  id: number;
  element_count: number;
  actor: string | null;
  created_at: number;
}

export function HistoryDialog({ boardId, canRestore, onClose }: { boardId: string; canRestore: boolean; onClose: () => void }) {
  const [snaps, setSnaps] = useState<Snapshot[] | null>(null);
  useEffect(() => {
    api<Snapshot[]>(`/api/boards/${boardId}/snapshots`).then(setSnaps);
  }, [boardId]);
  const restore = async (id: number) => {
    if (!confirm("Restore this version for everyone? Current content will be replaced (you can restore again later).")) return;
    await api(`/api/boards/${boardId}/snapshots/${id}/restore`, { method: "POST" });
    onClose();
  };
  return (
    <Modal title="Version history" onClose={onClose}>
      <p className="muted">Snapshots are saved automatically ~10 s after changes (last 50 kept).</p>
      <div className="list">
        {snaps === null && <p className="muted">Loading…</p>}
        {snaps?.length === 0 && <p className="muted">No snapshots yet.</p>}
        {snaps?.map((s) => (
          <div key={s.id} className="list-item">
            <span>
              <b>{fmtTime(s.created_at)}</b> · {s.element_count} elements{s.actor ? ` · by ${s.actor}` : ""}
            </span>
            {canRestore && (
              <button className="btn small" onClick={() => restore(s.id)}>
                Restore
              </button>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
