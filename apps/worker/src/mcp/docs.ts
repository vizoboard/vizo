export const INSTRUCTIONS = `Vizo is a collaborative whiteboard. Humans watch your drawing live in their browsers.

Workflow:
1. list_boards or create_board (share the returned url with the user so they can watch).
2. Prefer draw_diagram with a semantic spec — layout, sizing and arrows are automatic. Use one diagram per idea; several small diagrams beat one huge one.
3. To change a diagram: get_diagram → edit the spec → update_diagram (keeps position, morphs in place).
4. To explain: highlight (point at elements), annotate (sticky-note callouts), add_shapes for free notes or code snippets, add_image for screenshots, logos or photos.
5. When the user refers to "this"/"that", call get_user_selection. Call get_board to see what humans drew.

Element ids of diagram nodes are "<diagramId>.n.<nodeId>" (participants: ".p.", edges: ".e.<index>").`;

/** Appended to INSTRUCTIONS for clients connected without the vizo-mcp proxy. */
export const DIRECT_NOTE = (origin: string) =>
  `This connection has no draw_diagram/update_diagram: diagrams are laid out on the agent's machine by the vizo-mcp proxy, not on the server. ` +
  `To draw diagrams, connect through it (command at ${origin || "<server>"}/app/settings). Here, use add_shapes, connect, annotate, add_image and highlight.`;

export const SPEC_GUIDE = `Spec examples (ids are your own short identifiers):
flowchart: {"kind":"flowchart","title":"Checkout","direction":"TB","nodes":[{"id":"a","label":"Start","shape":"terminal"},{"id":"b","label":"Cart empty?","shape":"decision"},{"id":"c","label":"Pay"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"c","label":"no"}],"groups":[{"id":"g","label":"Payment","children":["c"]}]}
component: {"kind":"component","title":"System","nodes":[{"id":"web","label":"Web","type":"client","tech":"React"},{"id":"api","label":"API","type":"service"},{"id":"db","label":"Orders","type":"database","tech":"Postgres"}],"edges":[{"from":"web","to":"api","label":"REST"},{"from":"api","to":"db"}],"groups":[{"id":"be","label":"Backend","children":["api","db"]}]}
class: {"kind":"class","classes":[{"id":"a","name":"Animal","stereotype":"abstract","attributes":["- name: string"],"methods":["+ speak(): void"]},{"id":"d","name":"Dog"}],"relations":[{"from":"d","to":"a","type":"inheritance"}]}
sequence: {"kind":"sequence","participants":[{"id":"u","label":"User","type":"actor"},{"id":"s","label":"Server"}],"messages":[{"from":"u","to":"s","label":"GET /"},{"from":"s","to":"u","label":"200","type":"return"}],"fragments":[{"type":"loop","label":"retry","fromMessage":0,"toMessage":1}]}
state: {"kind":"state","states":[{"id":"i","type":"initial"},{"id":"on","label":"On"},{"id":"off","label":"Off"}],"transitions":[{"from":"i","to":"off"},{"from":"off","to":"on","label":"press"}]}
mindmap: {"kind":"mindmap","root":{"label":"Topic","children":[{"label":"Idea A","children":[{"label":"Detail"}]},{"label":"Idea B"}]}}
Options: "style":"clean" for crisp lines (default "sketch"); "direction":"LR" for wide flows; node "color" from gray/red/pink/grape/violet/indigo/blue/cyan/teal/green/lime/yellow/orange.
Images: upload with add_image (place:false if it's only for a diagram), then give a flowchart/component node "image":"<fileId>" to show the picture above its label, e.g. {"id":"pg","label":"Orders DB","type":"database","image":"<fileId>","imageSize":64}. imageSize is the picture's longer side (default 96). Add "imagePlacement":"beside" to keep the node's own shape and put the picture next to it instead (right of it in TB, below it in LR); arrows still attach to the node.
Keep labels short (≤ 6 words); put detail in component "description" or in annotate notes.`;

export const EXPLAIN_PROMPT = (topic: string, boardId?: string) => `Explain "${topic}" to me visually on a Vizo whiteboard.

${boardId ? `Use board ${boardId}.` : "Create a new board with create_board and give me its URL first."}

Do this in passes, drawing each diagram as soon as it is ready:
1. Study the code/system first (read files as needed).
2. Big picture: a component diagram of the main parts and how they talk.
3. The most important flow: a sequence diagram (or flowchart for logic-heavy code).
4. Core data model or key abstractions: a class diagram.
5. Use annotate to add 2–4 short notes on the non-obvious parts, and highlight while you narrate.
Place later diagrams next to earlier ones (placement.near). After drawing, summarize in chat what each diagram shows.`;
