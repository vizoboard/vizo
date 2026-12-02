// Builds a third-party notices file from the npm packages a bundle actually contains: for each
// package, its name, version, license and LICENSE file (MIT, BSD and most others require shipping
// that text with every copy). Used by the web app's Vite build and by vizo-mcp's build.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const licenseText = (name) => readFileSync(join(here, "licenses", name), "utf8").trim();

/** Packages whose npm tarball has no license file: the text from their repository (or README). */
const MISSING = [
  [/^@excalidraw\/excalidraw$/, "excalidraw-MIT.txt"],
  [/^@radix-ui\//, "radix-ui-MIT.txt"],
  [/^fastdom$/, "fastdom-MIT.txt"],
  [/^fuzzy$/, "fuzzy-MIT.txt"],
  [/^react-remove-scroll-bar$/, "react-remove-scroll-bar-MIT.txt"],
];
const missingText = (name) => {
  const hit = MISSING.find(([re]) => re.test(name));
  return hit ? licenseText(hit[1]) : null;
};

/** The package directory a bundled file came from, or null for our own code. */
function packageDir(file) {
  const i = file.lastIndexOf(`${sep}node_modules${sep}`);
  if (i < 0) return null;
  const parts = file.slice(i + 14).split(sep);
  return file.slice(0, i + 14) + (parts[0].startsWith("@") ? join(parts[0], parts[1]) : parts[0]);
}

/** The package's license file, plus its NOTICE file if it has one (Apache-2.0 requires both). */
function readLicense(dir) {
  const names = readdirSync(dir);
  const read = (re) => names.filter((n) => re.test(n)).map((n) => readFileSync(join(dir, n), "utf8").trim());
  const license = read(/^(licen[cs]e|copying)([-.](md|txt|mit))?$/i);
  return license.length ? [...license, ...read(/^notice(\.(md|txt))?$/i)].join("\n\n") : null;
}

/**
 * Notices for the packages that `files` (absolute paths of bundled modules) belong to, followed by
 * any `extra` sections ({title, body}). Throws if a package has neither a license file nor an entry
 * in MISSING, so a new dependency can't ship without its notice.
 */
export function thirdPartyNotices(files, { product, extra = [] }) {
  const pkgs = new Map();
  for (const f of files) {
    const dir = packageDir(f.replace(/[?#].*$/, ""));
    if (!dir || pkgs.has(dir) || !existsSync(join(dir, "package.json"))) continue;
    pkgs.set(dir, JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
  }
  const byName = new Map();
  const missing = [];
  for (const [dir, p] of pkgs) {
    const key = `${p.name}@${p.version}`;
    if (byName.has(key)) continue;
    const text = readLicense(dir) ?? missingText(p.name);
    if (!text) { missing.push(`${key} (${p.license ?? "no license field"}, ${p.repository?.url ?? p.repository ?? p.homepage ?? "?"})`); continue; }
    const repo = p.repository?.url ?? p.repository ?? p.homepage;
    const source = typeof repo === "string" ? repo.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "").replace(/^git@github\.com:/, "https://github.com/").replace(/^(github:)?([\w.-]+\/[\w.-]+)$/, "https://github.com/$2") : null;
    byName.set(key, { source, license: typeof p.license === "string" ? p.license : p.license ? JSON.stringify(p.license) : "see below", text });
  }
  if (missing.length) throw new Error(`third-party notices: no license file in ${missing.join("; ")}. Add each text to scripts/licenses and to MISSING`);
  const rule = "-".repeat(78);
  const sections = [...byName].sort(([a], [b]) => a.localeCompare(b)).map(([key, { license, source, text }]) => `${rule}\n${key} (${license})${source ? `\nSource: ${source}` : ""}\n${rule}\n\n${text}\n`);
  for (const e of extra) sections.push(`${rule}\n${e.title}\n${rule}\n\n${e.body.trim()}\n`);
  return `${product} includes the following third-party software. Each is used under the license shown.\n\n${sections.join("\n")}`;
}
