# Fonts

Copied from `@excalidraw/excalidraw` 0.18.1 (`dist/prod/fonts`), so exported images use the same
fonts as the Vizo editor. `fonts.json` lists each file's family, Excalidraw font id and the
`unicode-range` Excalidraw serves it for. SVG exports embed the woff2 files; the build converts
them to TTF in `dist/fonts` for PNG rendering (resvg reads TrueType, not WOFF2).

| Family | License |
| --- | --- |
| Excalifont, Virgil | SIL Open Font License 1.1 (Excalidraw) |
| Nunito | SIL Open Font License 1.1 (The Nunito Project Authors) |
| Lilita One | SIL Open Font License 1.1 (Juan Montoreano) |
| Comic Shanns | MIT (Shannon Miwa, jesusmgg) |
| Cascadia Code | SIL Open Font License 1.1 (Microsoft) |
| Liberation Sans 1.x | GPL v2 with a font-embedding exception (Red Hat; digitized by Ascender) |

Full texts: `THIRD_PARTY_NOTICES.md` at the repository root; the npm package ships them in `dist/THIRD_PARTY_NOTICES.txt`.
