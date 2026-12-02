// Writes dist/THIRD_PARTY_NOTICES.txt: the licenses of the npm packages esbuild bundled into
// dist/index.js (from its metafile) and of the fonts in dist/fonts. Packages left external
// (the MCP SDK, elkjs, zod, resvg) are installed by npm with their own license files.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { licenseText, thirdPartyNotices } from "../../../scripts/third-party-notices.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const metaPath = resolve(root, "dist/meta.json");
const meta = JSON.parse(readFileSync(metaPath, "utf8"));
rmSync(metaPath);
// Metafile inputs are relative to the working directory esbuild ran in (this package).
const files = Object.keys(meta.inputs).map((f) => resolve(root, f));

const ofl = licenseText("OFL-1.1.txt");
const font = (family, copyright, license = ofl) => ({ title: `${family} font`, body: `${copyright}\n\n${license}` });
const fonts = [
  font("Excalifont", "Copyright (c) 2024 by Excalidraw."),
  font("Virgil", "Copyright (c) 2021 - Present, Ellinor Rapp, with Reserved Font Name Virgil."),
  font("Nunito", "Copyright 2014 The Nunito Project Authors (https://github.com/googlefonts/nunito)"),
  font("Lilita One", 'Copyright (c) 2011 Juan Montoreano (juan@remolacha.biz), with Reserved Font Names "Lilita One"'),
  font("Cascadia Code", "Copyright (c) 2019 - Present, Microsoft Corporation, with Reserved Font Name Cascadia Code."),
  font(
    "Comic Shanns",
    "Copyright (c) 2018 Shannon Miwa\nCopyright (c) 2023 Jesus Gonzalez\nCopyright (c) 2023 Rodrigo Batista de Moraes\nCopyright (c) 2024 Fini Jastrow\nCopyright (c) 2024 Kyle Beechly",
    licenseText("mit-body.txt"),
  ),
  font(
    "Liberation Sans 1.x",
    "Digitized data copyright (c) 2007 Ascender Corporation. All rights reserved.\nLIBERATION is a trademark of Red Hat, Inc.",
    `${licenseText("Liberation-1.x.txt")}\n\n${licenseText("GPL-2.0.txt")}`,
  ),
];

// The SVG export (packages/diagram/src/export/svg.ts) is ported from Excalidraw's own.
const excalidraw = { title: "Excalidraw (the SVG export is ported from its exportToSvg)\nSource: https://github.com/excalidraw/excalidraw", body: licenseText("excalidraw-MIT.txt") };
const out = thirdPartyNotices(files, { product: "vizo-mcp", extra: [excalidraw, ...fonts] });
writeFileSync(resolve(root, "dist/THIRD_PARTY_NOTICES.txt"), out);
