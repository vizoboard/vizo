import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@excalidraw/excalidraw/index.css";
import "./styles.css";
import { api, type Me } from "./lib/api";
import { BoardPage } from "./pages/Board";
import { Dashboard } from "./pages/Dashboard";
import { Settings } from "./pages/Settings";
import { Login } from "./pages/Login";
import { Preview } from "./pages/Preview";

function usePath() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const f = () => setPath(location.pathname);
    addEventListener("popstate", f);
    return () => removeEventListener("popstate", f);
  }, []);
  return path;
}

function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  useEffect(() => {
    api<Me>("/api/me")
      .then(setMe)
      .catch(() => setMe(null));
  }, []);

  if (path === "/dev/preview") return <Preview />;
  if (me === undefined) return <div className="center-page muted">Loading…</div>;

  // The app lives under /app ("/" is the landing page, served by the Worker).
  const board = path.match(/^\/app\/b\/([A-Za-z0-9_-]+)/);
  if (board) return <BoardPage key={board[1]} boardId={board[1]} me={me} />;
  if (!me || path === "/app/login") return <Login />;
  if (path === "/app/settings") return <Settings me={me} />;
  return <Dashboard me={me} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
