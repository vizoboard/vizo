export type Role = "owner" | "editor" | "viewer";

export interface Me {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
}

export interface BoardInfo {
  id: string;
  title: string;
  owner_id: string;
  owner_name?: string;
  role: Role;
  created_at: number;
  updated_at: number;
  has_thumbnail?: number;
  signedIn?: boolean;
  /** The owner has no trial or subscription: view-only for everyone. */
  locked?: boolean;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function shareTokenFromUrl(): string | null {
  return new URLSearchParams(location.search).get("share");
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const share = shareTokenFromUrl();
  if (share) headers.set("X-Share-Token", share);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(init.json);
  }
  const res = await fetch(path, { ...init, headers, body, credentials: "same-origin" });
  if (!res.ok) {
    const msg = await res.json().then((j: any) => j.error).catch(() => res.statusText);
    throw new ApiError(res.status, msg || res.statusText);
  }
  const ct = res.headers.get("Content-Type") ?? "";
  return (ct.includes("json") ? res.json() : res.text()) as Promise<T>;
}

export const fmtTime = (t: number) => {
  const d = Date.now() - t;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} h ago`;
  return new Date(t).toLocaleDateString();
};

export function navigate(path: string) {
  history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}
