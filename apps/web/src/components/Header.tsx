import { api, navigate, type Me } from "../lib/api";

export function Header({ me }: { me: Me }) {
  const logout = async () => {
    await api("/auth/logout", { method: "POST" });
    location.href = "/";
  };
  return (
    <header className="header">
      <a
        className="logo"
        href="/app"
        onClick={(e) => {
          e.preventDefault();
          navigate("/app");
        }}
      >
        ✏️ Vizo
      </a>
      <nav>
        <a
          href="/app/settings"
          onClick={(e) => {
            e.preventDefault();
            navigate("/app/settings");
          }}
        >
          Connect AI agents
        </a>
        <span className="user">
          {me.avatar_url && <img src={me.avatar_url} alt="" referrerPolicy="no-referrer" />}
          {me.name}
        </span>
        <button className="btn small" onClick={logout}>
          Sign out
        </button>
      </nav>
    </header>
  );
}
