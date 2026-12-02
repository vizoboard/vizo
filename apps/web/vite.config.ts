import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error plain JS build helper
import { licenseText, thirdPartyNotices } from "../../scripts/third-party-notices.mjs";

/** Writes dist/third-party-notices.txt: the license of every npm package in the bundle. */
const notices = (): Plugin => ({
  name: "vizo-third-party-notices",
  apply: "build",
  generateBundle() {
    const source = thirdPartyNotices([...this.getModuleIds()], {
      product: "The Vizo web app",
      extra: [
        {
          // The landing page's headings (public/landing/Excalifont-Regular.woff2, unmodified).
          title: "Excalifont font (SIL Open Font License 1.1)",
          body: `Copyright (c) 2024 by Excalidraw.\n\n${licenseText("OFL-1.1.txt")}`,
        },
        {
          // Excalidraw's UI font, served from this app's assets.
          title: "Assistant font (SIL Open Font License 1.1)",
          body: `Copyright 2020 The Assistant Project Authors (https://github.com/hafontia/Assistant). Copyright 2010 The Source Sans Pro Authors (https://github.com/adobe-fonts/source-sans-pro), with Reserved Font Name 'Source'. Source is a trademark of Adobe Systems Incorporated in the United States and/or other countries.\n\n${licenseText("OFL-1.1.txt")}`,
        },
      ],
    });
    this.emitFile({ type: "asset", fileName: "third-party-notices.txt", source });
  },
});

// `pnpm dev:web` runs Vite on :5173 and proxies API/WS/auth to `wrangler dev` on :8787.
export default defineConfig({
  plugins: [react(), notices()],
  define: { "process.env.IS_PREACT": JSON.stringify("false") },
  server: {
    proxy: {
      "/api": { target: "http://localhost:8787", ws: true },
      "/auth": "http://localhost:8787",
    },
  },
  build: {
    chunkSizeWarningLimit: 4000,
    // landing.html is the static marketing page the Worker serves at / to signed-out visitors.
    rollupOptions: { input: { main: "index.html", landing: "landing.html" } },
  },
});
