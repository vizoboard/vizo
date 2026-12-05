import { useEffect, useState } from "react";
import { api, fmtTime, type Me } from "../lib/api";
import { Header } from "../components/Header";
import { CopyField } from "../components/Dialogs";
import { daysLeft, fmtDate, getBilling, manageBilling, PLANS, subscribe, type Billing } from "../lib/billing";

interface Agent {
  id: string;
  client: string;
  created_at: number;
  expires_at: number | null;
}

interface Token {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

export function Settings({ me }: { me: Me }) {
  const [tokens, setTokens] = useState<Token[]>([]);
  const [fresh, setFresh] = useState<string | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const load = () => {
    api<Token[]>("/api/tokens").then(setTokens);
    api<Agent[]>("/api/agents").then(setAgents);
  };
  useEffect(() => {
    load();
    document.title = "Connect AI agents · Vizo";
  }, []);
  const create = async () => {
    const name = prompt("Token name (e.g. 'laptop claude code')", "API token");
    if (!name) return;
    const r = await api<{ token: string }>("/api/tokens", { method: "POST", json: { name } });
    setFresh(r.token);
    load();
  };
  const revoke = async (id: string) => {
    if (!confirm("Revoke this token? Agents using it will stop working.")) return;
    await api(`/api/tokens/${id}`, { method: "DELETE" });
    load();
  };
  const disconnect = async (id: string) => {
    if (!confirm("Disconnect this agent? It will have to ask for access again.")) return;
    await api(`/api/agents/${id}`, { method: "DELETE" });
    load();
  };
  const origin = location.origin;
  const tok = fresh ?? "vz_YOUR_TOKEN";
  // `--scope user` makes the server available in every project, not just the current directory.
  const [userScope, setUserScope] = useState(true);
  const scope = userScope ? " --scope user" : "";
  const claudeLabel = (
    <div className="row between cmd-label">
      <label>Claude Code</label>
      <label className="check" title="Add Vizo for all your projects instead of only the current one">
        <input type="checkbox" checked={userScope} onChange={(e) => setUserScope(e.target.checked)} /> User scope
      </label>
    </div>
  );

  return (
    <div className="page">
      <Header me={me} />
      <main className="container narrow">
        <h1>Connect AI agents</h1>
        <p className="muted">
          Vizo is an MCP server. Agents can create boards, draw flowcharts, architecture, UML and mind maps, and annotate what you select — live, while you watch.
        </p>

        <h2>vizo-mcp (recommended)</h2>
        <p>
          A small local proxy: it lays diagrams out and handles images on your machine, so it has every tool. Uses a personal API token
          (create one below).
        </p>
        {claudeLabel}
        <CopyField value={`claude mcp add${scope} vizo -- npx -y vizo-mcp@latest --url ${origin} --token ${tok}`} />
        <label>JSON config (Claude Desktop, etc.)</label>
        <pre className="code">
          {JSON.stringify({ mcpServers: { vizo: { command: "npx", args: ["-y", "vizo-mcp@latest", "--url", origin, "--token", tok] } } }, null, 2)}
        </pre>

        <h2>Remote MCP</h2>
        <p>
          For clients that can't run a local command (claude.ai connectors, for example). Sign in and approve access when asked. Agents can read
          boards, add shapes, notes, connectors and images, and point at things — but not draw auto-laid-out diagrams, which need vizo-mcp.
        </p>
        {claudeLabel}
        <CopyField value={`claude mcp add${scope} --transport http vizo ${origin}/mcp`} />
        <label>Server URL (Claude Desktop / claude.ai connectors, Cursor, etc.)</label>
        <CopyField value={`${origin}/mcp`} />
        <p className="muted small">
          Clients that accept custom headers can also call <code>{origin}/mcp</code> with <code>Authorization: Bearer {"<token>"}</code>.
        </p>

        <div className="row between">
          <h2>API tokens</h2>
          <button className="btn" onClick={create}>
            + New token
          </button>
        </div>
        {fresh && (
          <div className="notice">
            <b>Copy your new token now — it won't be shown again.</b>
            <CopyField value={fresh} />
          </div>
        )}
        <div className="list">
          {tokens.length === 0 && <p className="muted">No tokens.</p>}
          {tokens.map((t) => (
            <div key={t.id} className="list-item">
              <span>
                <b>{t.name}</b> · created {fmtTime(t.created_at)} · {t.last_used_at ? `used ${fmtTime(t.last_used_at)}` : "never used"}
              </span>
              <button className="btn small danger" onClick={() => revoke(t.id)}>
                Revoke
              </button>
            </div>
          ))}
        </div>

        <h2>Connected agents</h2>
        <p className="muted small">AI clients you allowed through Remote MCP sign-in. Access lapses after 30 days unless the agent renews it.</p>
        <div className="list">
          {agents.length === 0 && <p className="muted">No connected agents.</p>}
          {agents.map((a) => (
            <div key={a.id} className="list-item">
              <span>
                <b>{a.client}</b> · allowed {fmtTime(a.created_at)}
                {a.expires_at ? ` · until ${new Date(a.expires_at).toLocaleDateString()}` : ""}
              </span>
              <button className="btn small danger" onClick={() => disconnect(a.id)}>
                Disconnect
              </button>
            </div>
          ))}
        </div>

        <h2>Try it</h2>
        <p>Ask your agent something like:</p>
        <pre className="code">Create a Vizo board and explain the architecture of this repo with a component diagram, then a sequence diagram of the main request flow.</pre>
        <p className="muted small">Signed in as {me.email}. Agents act with your permissions.</p>
        <p className="muted small">
          Vizo is open source under the AGPL: <a href="https://github.com/vizoboard/vizo" rel="noopener">source code</a>. It is built on
          Excalidraw and other open-source software: <a href="/third-party-notices.txt">licenses</a>.
        </p>

        <Plan />
        <DeleteAccount me={me} />
      </main>
    </div>
  );
}

/**
 * Vizo Cloud plan: trial days left, Subscribe (Stripe Checkout), Manage billing (Stripe portal).
 * Hidden when this Vizo has no billing. Back from Checkout (?billing=done), it polls until the
 * webhook has recorded the subscription.
 */
function Plan() {
  const [b, setB] = useState<Billing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const returning = new URLSearchParams(location.search).get("billing") === "done";
  useEffect(() => {
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const load = () =>
      getBilling().then((r) => {
        setB(r);
        if (returning && r.status !== "active" && r.status !== "past_due" && ++tries < 10) timer = setTimeout(load, 1500);
      });
    load();
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (b && (returning || location.hash === "#plan")) document.getElementById("plan")?.scrollIntoView();
  }, [!!b]);
  if (!b || b.status === "off") return null;
  const go = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const live = b.status === "active" || b.status === "past_due";
  return (
    <section id="plan">
      <h2>Plan</h2>
      {b.status === "free" && <p>Your account is free: no billing.</p>}
      {b.status === "trial" && (
        <p>
          Free trial: <b>{daysLeft(b.trialEndsAt!)} days left</b> (until {fmtDate(b.trialEndsAt!)}). Subscribe any time; the days left
          stay free and your first payment is when the trial ends.
        </p>
      )}
      {b.status === "lapsed" && (
        <p className="notice">
          <span>
            Your {b.hasCustomer ? "subscription" : "trial"} ended{b.lapsedAt ? ` on ${fmtDate(b.lapsedAt)}` : ""}. Your boards are
            read-only: you can open, export and delete them. Subscribe to edit them again.
          </span>
        </p>
      )}
      {b.status === "active" && (
        <p>
          Vizo Cloud, billed {b.interval === "year" ? "yearly" : "monthly"}.{" "}
          {b.cancelAt ? `Ends on ${fmtDate(b.cancelAt)}; it won't renew.` : b.periodEnd ? `Next payment on ${fmtDate(b.periodEnd)}.` : ""}
        </p>
      )}
      {b.status === "past_due" && (
        <p className="notice">
          <span>Your last payment didn't go through. Update your card in Manage billing to keep your boards editable.</span>
        </p>
      )}
      {returning && !live && b.status !== "free" && <p className="muted small">Confirming your subscription…</p>}
      {(b.status === "trial" || b.status === "lapsed") && (
        <div className="row gap-sm">
          {(["month", "year"] as const).map((i) => (
            <button key={i} className={`btn${i === "year" ? " primary" : ""}`} disabled={busy} onClick={go(() => subscribe(i))}>
              Subscribe: {PLANS[i].price} / {PLANS[i].per}
            </button>
          ))}
        </div>
      )}
      {b.hasCustomer && (
        <p>
          <button className="btn" disabled={busy} onClick={go(manageBilling)}>
            Manage billing
          </button>{" "}
          <span className="muted small">Change plan or card, download invoices, or cancel.</span>
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <p className="muted small">Only board owners pay. People you share boards with, and agents, don't need a plan.</p>
    </section>
  );
}

/** Deletes the account after the user types their email; the server deletes boards in batches until done. */
function DeleteAccount({ me }: { me: Me }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim().toLowerCase() === me.email.toLowerCase();
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      for (;;) {
        const r = await api<{ done: boolean }>("/api/me", { method: "DELETE", json: { confirm: typed } });
        if (r.done) break;
      }
      location.href = "/";
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <section className="danger-zone">
      <h2>Delete account</h2>
      <p>
        Deletes your account and everything you own, immediately and for good: your boards (also for everyone you shared them with), their
        images and history, your API tokens and connected agents. You are removed from boards other people shared with you; what you drew
        on those stays.
      </p>
      {!open ? (
        <button className="btn danger" onClick={() => setOpen(true)}>
          Delete my account…
        </button>
      ) : (
        <div className="confirm-delete">
          <label htmlFor="confirm-email">
            Type <b>{me.email}</b> to confirm
          </label>
          <input id="confirm-email" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={busy} />
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button className="btn" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </button>
            <button className="btn danger-solid" onClick={remove} disabled={!matches || busy}>
              {busy ? "Deleting…" : "Delete account and boards"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
