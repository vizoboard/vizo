# vizo-mcp

stdio MCP proxy for a [Vizo](https://vizo.appricot.co.uk) whiteboard server, for MCP clients that only speak stdio.

```sh
claude mcp add vizo -- npx -y vizo-mcp@latest --url https://vizo.appricot.co.uk --token vz_…
```

Create a token at `<url>/app/settings`. `VIZO_URL` and `VIZO_TOKEN` work instead of the flags.

Diagrams (`draw_diagram`, `update_diagram`) are laid out on your machine and sent to the server finished. The proxy's layout version must match the server's: if they differ, the server refuses the call and asks you to update. With `vizo-mcp@latest` in the command, as above, restarting your MCP client is enough: npx checks for a newer version on each start (without `@latest` it keeps reusing the copy it cached first).

## Adding images

`add_image` also takes a local file `path` here (up to 20 MB): the proxy uploads the file straight to the board with your token, then places it by its `fileId`, so large images don't have to fit in an MCP request. The image is placed on the board, or with `place: false` only uploaded, and the returned `fileId` can be used as a flowchart or component node's `image` to show the picture in a diagram: inside the node by default, or next to it with `"imagePlacement": "beside"`.

## Exporting images

The proxy adds an `export_image` tool: it saves a board, or chosen diagrams or elements, as PNG or SVG on your machine. It also returns a small preview, so the agent can check what it drew. Rendering happens locally: the server only hands over the board's elements and images (`get_board_scene`, which only the proxy can see). It uses the same hand-drawn strokes and fonts as the editor.

- SVG files embed the fonts they use.
- PNGs are drawn with [resvg](https://github.com/RazrFalcon/resvg). Characters the bundled fonts lack (e.g. Chinese, Japanese) use a system font. Emoji are left out of PNGs, because resvg can't draw color emoji fonts; SVGs keep them.
- Fonts are Excalidraw's, under their own licenses: see `fonts/README.md`.

