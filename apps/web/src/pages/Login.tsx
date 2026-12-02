import { useEffect, useState } from "react";
import { api } from "../lib/api";

export function Login() {
  const [cfg, setCfg] = useState<{ devLogin: boolean; google: boolean } | null>(null);
  const [name, setName] = useState("");
  useEffect(() => {
    api<{ devLogin: boolean; google: boolean }>("/api/config").then(setCfg);
    document.title = "Sign in · Vizo";
  }, []);
  const query = new URLSearchParams(location.search);
  const next = query.get("next") || "/app";
  // Set by the Google callback when SIGNUPS is "invite" and this account isn't a tester.
  const closed = query.has("closed");
  return (
    <div className="center-page login">
      <div className="login-card">
        <div className="logo big">✏️ Vizo</div>
        <p className="muted">A collaborative whiteboard where you and your AI agents draw diagrams together.</p>
        {closed && (
          <p className="notice-box">
            Vizo is in closed testing, and that Google account isn't on the tester list yet. Vizo is open source, so you can <a href="https://github.com/vizoboard/vizo#self-hosting" rel="noopener">host it yourself</a> today.
          </p>
        )}
        {cfg?.google !== false && (
          <a className="btn primary wide" href={`/auth/google/login?next=${encodeURIComponent(next)}`}>
            Sign in with Google
          </a>
        )}
        {cfg?.devLogin && (
          <form className="dev-login" action="/auth/dev-login" method="get">
            <input type="hidden" name="next" value={next} />
            <input name="name" placeholder="Dev user name" value={name} onChange={(e) => setName(e.target.value)} />
            <button className="btn wide">Dev sign-in (local only)</button>
          </form>
        )}
      </div>
    </div>
  );
}
