import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { rmSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p) => resolve(here, "..", "src", p);

// ---------------------------------------------------------------------------
// Stubs. d3's simulation/zoom/drag are replaced by a tiny recording harness so
// the real draw() path in graph.ts can run under Node, with a fake 2D context.
// ---------------------------------------------------------------------------
const d3Stub = `
export class ZoomTransform {
  constructor(k = 1, x = 0, y = 0) { this.k = k; this.x = x; this.y = y; }
  invertX(x) { return (x - this.x) / this.k; }
  invertY(y) { return (y - this.y) / this.k; }
}
export const zoomIdentity = new ZoomTransform(1, 0, 0);
export const pointer = () => [0, 0];
export function forceSimulation(nodes) {
  const sim = {
    nodes,
    _find: null,
    _linkForce: null,
    _forces: {},
    force(name, f) {
      if (f !== undefined) {
        sim._forces[name] = f;
        if (name === "link") { sim._linkForce = f; f.initialize && f.initialize(nodes); }
        return sim;
      }
      return sim._forces[name];
    },
    alphaTarget() { return sim; },
    restart() { return sim; },
    stop() { return sim; },
    on() { return sim; },
    find(x, y, r) { return sim._find ? sim._find(x, y, r) : null; },
  };
  return sim;
}
export const forceManyBody = () => ({ strength() { return forceManyBody(); } });
export const forceCenter = () => ({ strength() { return forceCenter(); } });
export const forceRadial = () => ({ strength() { return forceRadial(); } });
export const forceLink = (links) => ({
  _id: (d) => d.id,
  id(fn) { if (fn) { this._id = fn; } return this; },
  distance() { return this; },
  strength() { return this; },
  initialize(nodes) {
    // Mirror d3: replace endpoint ids with node objects.
    for (const l of links) {
      if (typeof l.source !== "object") l.source = nodes.find((n) => this._id(n) === l.source);
      if (typeof l.target !== "object") l.target = nodes.find((n) => this._id(n) === l.target);
    }
  },
});
export const drag = () => ({ container() { return this; }, subject() { return this; }, on() { return this; } });
export const zoom = () => ({ scaleExtent() { return this; }, on() { return this; }, transform() { return this; } });
export function select() {
  const holder = { _on: {} };
  const chain = {
    attr() { return chain; },
    call() { return chain; },
    on(name, fn) { holder._on[name] = fn; return chain; },
    select() { return chain; },
  };
  chain._holder = holder;
  return chain;
}
`;

// A recording CanvasRenderingContext2D: records every arc() with the alpha,
// fillStyle and radius in effect at that moment.
function makeRecordingContext() {
  const arcs = [];
  const lines = [];
  const ctx = {
    globalAlpha: 1,
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    lineCap: "butt",
    _arcs: arcs,
    _lines: lines,
    save() {},
    restore() {},
    clearRect() {},
    translate() {},
    scale() {},
    beginPath() {},
    moveTo(x, y) { ctx._pendingMove = { x, y }; },
    lineTo(x, y) { lines.push({ x1: ctx._pendingMove?.x, y1: ctx._pendingMove?.y, x2: x, y2: y, alpha: ctx.globalAlpha, width: ctx.lineWidth }); },
    stroke() {},
    arc(x, y, r) { arcs.push({ x, y, r, alpha: ctx.globalAlpha, fill: ctx.fillStyle, stroke: ctx.strokeStyle, lineWidth: ctx.lineWidth }); },
    fill() { arcs[arcs.length - 1].didFill = true; },
  };
  return ctx;
}

const outfile = resolve(here, ".graph-canvas-bundle.mjs");
const entry = `
import { Graph } from "${src("graph.ts").replace(/\\/g, "/")}";
import { loadGraphData, database } from "${src("nodes-treatment.ts").replace(/\\/g, "/")}";
export { Graph, loadGraphData, database };
`;

await build({
  stdin: { contents: entry, resolveDir: here, loader: "ts", sourcefile: "canvas-entry.ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  logLevel: "silent",
  plugins: [
    {
      name: "stubs",
      setup(b) {
        b.onResolve({ filter: /^d3$/ }, () => ({ path: resolve(here, "stub-d3-canvas.mjs") }));
        b.onLoad({ filter: /stub-d3-canvas\.mjs$/ }, () => ({ contents: d3Stub, loader: "js" }));
        b.onResolve({ filter: /wiki-api$/ }, () => ({ path: resolve(here, "stub-wiki-api.mjs") }));
        b.onLoad({ filter: /stub-wiki-api\.mjs$/ }, () => ({
          contents: "export const WikiAPI = { getAllPages: async () => [], getConnections: async () => [] };",
          loader: "js",
        }));
      },
    },
  ],
});

const { Graph, loadGraphData, database } = await import(pathToFileURL(outfile).href);

// Pretend browser globals.
globalThis.window = { innerWidth: 900, innerHeight: 600 };

const fixtures = [
  { id: 1, name: "A", link: "", categories: ["Categoria:Enigma do Medo"] },
  { id: 2, name: "B", link: "", categories: ["Categoria:Enigma do Medo"] },
  { id: 3, name: "C", link: "", categories: ["Categoria:O Segredo na Floresta"] },
  { id: 4, name: "D", link: "", categories: [] },
];
const links = [
  { originPage: 1, targetPage: 2 },
  { originPage: 1, targetPage: 3 },
];
loadGraphData(fixtures, links);
// Give nodes deterministic positions.
for (const [i, n] of database.nodes.entries()) {
  n.x = 100 + i * 100; n.y = 200; n.vx = 0; n.vy = 0;
}

const context = makeRecordingContext();
const canvasElement = {
  getContext: () => context,
};
// The d3-chain stub is mostly ignored; graph.ts keeps the context it gets here.
const controller = Graph(canvasElement, {});

let failures = 0;
const results = [];
const check = (name, cond, detail = "") => { results.push({ name, ok: !!cond, detail }); if (!cond) failures++; };

function lastFrame() {
  // The most recent draw() writes a full set of arcs (one per node).
  const arcs = context._arcs.slice(-database.nodes.length);
  return new Map(arcs.map((a, i) => [database.nodes[i].id, a]));
}

// Baseline: all opaque, coloured by category.
const base = lastFrame();
check("every node painted", base.size === database.nodes.length);
for (const node of database.nodes) {
  const arc = base.get(node.id);
  const expected = { 1: "#ff3333", 2: "#ff3333", 3: "#ffaa00", 4: "#8899aa" }[node.id];
  check(`node ${node.id} uses category colour`, arc && arc.fill === expected, arc && arc.fill);
  check(`node ${node.id} opaque at rest`, arc && arc.alpha === 1, arc && arc.alpha);
}

// Hover node 1 through the controller path (external hover from page panel).
controller.setHoveredNode(1);
const hover = lastFrame();
check("hovered node bright", hover.get(1).alpha === 1);
check("neighbour 2 bright", hover.get(2).alpha === 1);
check("neighbour 3 bright", hover.get(3).alpha === 1);
check("non-neighbour 4 dimmed", hover.get(4).alpha < 0.3, `alpha=${hover.get(4).alpha}`);
check("hovered node keeps its category colour", hover.get(1).fill === "#ff3333");
check("link to hovered node highlighted", context._lines.slice(-3).some((l) => l.alpha === 1));

// Clear hover.
controller.setHoveredNode(null);
const cleared = lastFrame();
check("clearing hover restores opacity", [1, 2, 3, 4].every((id) => cleared.get(id).alpha === 1));

// Category filter: only Floresta + neighbour.
controller.setCategoryFilter("Categoria:O Segredo na Floresta");
const filtered = lastFrame();
check("filter keeps category node bright", filtered.get(3).alpha === 1);
check("filter keeps its neighbour bright", filtered.get(1).alpha === 1);
check("filter dims unrelated node", filtered.get(4).alpha < 0.3, `alpha=${filtered.get(4).alpha}`);
check("filter dims non-category non-neighbour", filtered.get(2).alpha < 0.3);

controller.setCategoryFilter(null);
const clearedFilter = lastFrame();
check("clearing filter restores default", [1, 2, 3, 4].every((id) => clearedFilter.get(id).alpha === 1));

// Repeated redraws must produce identical frames (no accumulation).
controller.setHoveredNode(1);
const frameA = lastFrame();
for (let i = 0; i < 50; i++) controller.setHoveredNode(1); // no-ops, but exercise redraw path
const sim = controller;
// Trigger draws through filter toggles that return to the same state.
controller.setCategoryFilter("Enigma do Medo");
controller.setCategoryFilter(null);
const frameB = lastFrame();
const same = [...frameA.keys()].every((id) => frameA.get(id).alpha === frameB.get(id).alpha && frameA.get(id).fill === frameB.get(id).fill);
check("redraw after unrelated filter toggles is identical", same);

for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? `  -> ${r.detail}` : ""}`);
console.log(`\n${results.length - failures}/${results.length} checks passed`);
controller.destroy();
try {
  rmSync(outfile, { force: true });
} catch {
  // best-effort cleanup of the generated bundle
}
process.exit(failures === 0 ? 0 : 1);
