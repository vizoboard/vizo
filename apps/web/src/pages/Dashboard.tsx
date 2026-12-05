import { useEffect, useRef, useState } from "react";
import { api, fmtTime, navigate, type BoardInfo, type Me } from "../lib/api";
import { Header } from "../components/Header";
import { downloadAll, importFiles } from "../lib/backup";
import { daysLeft, getBilling, type Billing } from "../lib/billing";

export function Dashboard({ me }: { me: Me }) {
  const [boards, setBoards] = useState<BoardInfo[] | null>(null);
  const load = () => api<BoardInfo[]>("/api/boards").then(setBoards);
  const [billing, setBilling] = useState<Billing | null>(null);
  useEffect(() => {
    load();
    getBilling().then(setBilling, () => {});
    document.title = "Boards · Vizo";
  }, []);

  const create = async () => {
    try {
      const b = await api<BoardInfo>("/api/boards", { method: "POST", json: { title: "Untitled board" } });
      navigate(`/app/b/${b.id}`);
    } catch (e) {
      setStatus({ text: e instanceof Error ? e.message : String(e), busy: false, error: true });
    }
  };
  const rename = async (b: BoardInfo) => {
    const title = prompt("Board title", b.title);
    if (!title) return;
    await api(`/api/boards/${b.id}`, { method: "PATCH", json: { title } });
    load();
  };
  /** "Download all" / "Import" progress or result; null when idle. */
  const [status, setStatus] = useState<{ text: string; busy: boolean; error?: boolean } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const run = async (work: (progress: (text: string) => void) => Promise<string>) => {
    const progress = (text: string) => setStatus({ text, busy: true });
    try {
      setStatus({ text: await work(progress), busy: false });
    } catch (e) {
      setStatus({ text: e instanceof Error ? e.message : String(e), busy: false, error: true });
    }
  };
  const exportAll = () =>
    run(async (progress) => {
      await downloadAll(boards ?? [], progress);
      return `Downloaded ${boards!.length} board${boards!.length === 1 ? "" : "s"}.`;
    });
  const importChosen = (files: File[]) =>
    run(async (progress) => {
      try {
        const n = await importFiles(files, progress);
        return `Imported ${n} board${n === 1 ? "" : "s"}.`;
      } finally {
        load();
      }
    });
  const busy = !!status?.busy;

  const remove = async (b: BoardInfo) => {
    if (!confirm(`Delete "${b.title}" permanently?`)) return;
    await api(`/api/boards/${b.id}`, { method: "DELETE" });
    load();
  };

  return (
    <div className="page">
      <Header me={me} />
      <main className="container">
        <div className="row between">
          <h1>Your boards</h1>
          <div className="row gap-sm">
            <button className="btn" onClick={exportAll} disabled={busy || !boards?.length} title="A zip of .excalidraw files, images included">
              Download all
            </button>
            <button className="btn" onClick={() => picker.current?.click()} disabled={busy} title=".excalidraw files, or a zip from Download all">
              Import…
            </button>
            <input
              ref={picker}
              type="file"
              accept=".excalidraw,.json,.zip,application/zip,application/json"
              multiple
              hidden
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = "";
                if (files.length) importChosen(files);
              }}
            />
            <button className="btn primary" onClick={create}>
              + New board
            </button>
          </div>
        </div>
        <PlanBanner billing={billing} />
        {status && (
          <p className={`status-line${status.error ? " error" : ""}`} role="status">
            {status.text}
            {!status.busy && (
              <button className="link" onClick={() => setStatus(null)} aria-label="Dismiss">
                ✕
              </button>
            )}
          </p>
        )}
        {boards === null && <p className="muted">Loading…</p>}
        {boards?.length === 0 && (
          <div className="empty">
            <p>No boards yet. Create one, or ask your AI agent to — see <a href="/app/settings">MCP setup</a>.</p>
          </div>
        )}
        <div className="grid">
          {boards?.map((b) => (
            <div key={b.id} className="card" onClick={() => navigate(`/app/b/${b.id}`)}>
              <div className="thumb">
                {b.has_thumbnail ? <img src={`/api/boards/${b.id}/thumbnail?v=${b.updated_at}`} alt="" /> : <span>✏️</span>}
              </div>
              <div className="card-body">
                <div className="card-title">{b.title}</div>
                <div className="muted small">
                  {b.role === "owner" ? "You" : b.owner_name} · {fmtTime(b.updated_at)}
                </div>
              </div>
              {b.role === "owner" && (
                <div className="card-actions" onClick={(e) => e.stopPropagation()}>
                  <button className="icon" title="Rename" onClick={() => rename(b)}>
                    ✎
                  </button>
                  <button className="icon" title="Delete" onClick={() => remove(b)}>
                    🗑
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}

/** Trial countdown (last week only), a failed payment, or read-only boards; links to the Plan section in Settings. */
function PlanBanner({ billing: b }: { billing: Billing | null }) {
  if (!b) return null;
  let text: string | null = null;
  if (b.status === "trial" && b.trialEndsAt && daysLeft(b.trialEndsAt) <= 7) {
    const d = daysLeft(b.trialEndsAt);
    text = `Your free trial ends in ${d} day${d === 1 ? "" : "s"}.`;
  } else if (b.status === "past_due") text = "Your last payment didn't go through. Update your card to keep editing.";
  else if (b.status === "lapsed") text = "Your boards are read-only because your trial or subscription has ended.";
  if (!text) return null;
  return (
    <p className={`status-line${b.status === "trial" ? "" : " error"}`} role="status">
      {text} <a href="/app/settings#plan">{b.status === "past_due" ? "Manage billing" : "Subscribe"}</a>
    </p>
  );
}
