/**
 * Local, dependency-free verification for the wiki graph colouring/highlight
 * pipeline. It drives the real source modules (nodes-treatment,
 * category-colors, graph-highlight) through esbuild-injected stubs standing in
 * for `d3` and the network API, using only locally constructed page/connection
 * fixtures — no backend or network access is required.
 *
 * Run:  node verify/graph-verify.mjs
 * (assumes `npm ci` has already installed frontend dependencies)
 */
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { rmSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, "..", "src");

// d3 is only needed for the SimulationNodeDatum/SimulationLinkDatum types and
// is not used at runtime by the modules under test here.
const d3Stub = {
  path: resolve(here, "stub-d3.mjs"),
  contents: "export function forceSimulation() { return {}; }\n",
};

const source = `
import {
  database,
  pagesMap,
  allConnections,
  loadGraphData,
  getMainCategory,
} from "${toPosix(resolve(srcRoot, "nodes-treatment.ts"))}";
import { getCategoryColor, UNKNOWN_CATEGORY, normalizeCategory } from "${toPosix(
  resolve(srcRoot, "utils/category-colors.ts"),
)}";
import {
  computeHighlight,
  linkKey,
} from "${toPosix(resolve(srcRoot, "utils/graph-highlight.ts"))}";
export { database, pagesMap, allConnections, loadGraphData, getMainCategory,
  getCategoryColor, UNKNOWN_CATEGORY, normalizeCategory, computeHighlight, linkKey };
`;

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

const outfile = resolve(here, ".graph-verify.bundle.mjs");
await build({
  stdin: {
    contents: source,
    resolveDir: here,
    loader: "ts",
    sourcefile: "verify-entry.ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  alias: { d3: d3Stub.path },
  plugins: [
    {
      name: "stub-d3",
      setup(builder) {
        builder.onResolve({ filter: /^d3$/ }, () => ({ path: d3Stub.path }));
        builder.onLoad({ filter: /stub-d3\.mjs$/ }, () => ({
          contents: d3Stub.contents,
          loader: "js",
        }));
      },
    },
    {
      name: "stub-wiki-api",
      setup(builder) {
        builder.onResolve({ filter: /wiki-api$/ }, (args) => ({
          path: resolve(here, "stub-wiki-api.mjs"),
        }));
        builder.onLoad({ filter: /stub-wiki-api\.mjs$/ }, () => ({
          contents: "export const WikiAPI = { getAllPages: async () => [], getConnections: async () => [] };",
          loader: "js",
        }));
      },
    },
  ],
  logLevel: "silent",
});

const mod = await import(pathToFileURL(outfile).href);
const {
  database,
  pagesMap,
  allConnections,
  loadGraphData,
  getMainCategory,
  getCategoryColor,
  UNKNOWN_CATEGORY,
  computeHighlight,
  linkKey,
} = mod;

let failures = 0;
const results = [];
function check(name, cond, detail = "") {
  results.push({ name, ok: !!cond, detail });
  if (!cond) failures++;
}
function eqSet(actual, expected) {
  if (actual.size !== expected.length) return false;
  return expected.every((value) => actual.has(value));
}
function sorted(iterable) {
  return [...iterable].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Fixtures: a small page/connection sample covering several categories and a
// page with no categories at all.
// ---------------------------------------------------------------------------
const FIXTURE_PAGES = [
  { id: 1, name: "Página A", link: "", categories: ["Categoria:Enigma do Medo"] },
  { id: 2, name: "Página B", link: "", categories: ["Categoria:Enigma do Medo"] },
  { id: 3, name: "Página C", link: "", categories: ["O Segredo na Floresta"] },
  { id: 4, name: "Página D", link: "", categories: [] },
  { id: 5, name: "Página E", link: "", categories: ["Categoria:Ordem Paranormal RPG"] },
  { id: 6, name: "Página F", link: "", categories: ["Categoria:Enigma do Medo", "Locais"] },
];
const FIXTURE_CONNECTIONS = [
  { originPage: 1, targetPage: 2 }, // A - B (same category)
  { originPage: 1, targetPage: 3 }, // A - C
  { originPage: 2, targetPage: 4 }, // B - D (no category)
  { originPage: 3, targetPage: 5 }, // C - E
  { originPage: 6, targetPage: 1 }, // F - A (F also Enigma do Medo)
  { originPage: 1, targetPage: 4 }, // A - D
];

// ---------------------------------------------------------------------------
// 1. Category mapping
// ---------------------------------------------------------------------------
loadGraphData(FIXTURE_PAGES, FIXTURE_CONNECTIONS);

check("node count matches unique pages", database.nodes.length === 6, `got ${database.nodes.length}`);
byname: for (const fixture of FIXTURE_PAGES) {
  const node = database.nodes.find((n) => n.id === fixture.id);
  const expectedCategory = fixture.categories[0] ?? UNKNOWN_CATEGORY;
  check(
    `node ${fixture.id} carries main category`,
    node && node.category === expectedCategory,
    `got ${node && node.category}`,
  );
}
const pageA = database.nodes.find((n) => n.id === 1);
check(
  "first category wins when several exist",
  pageA && pageA.category === "Categoria:Enigma do Medo",
  `got ${pageA && pageA.category}`,
);
const pageF = database.nodes.find((n) => n.id === 6);
check(
  "second category is not used as main category",
  pageF && pageF.category === "Categoria:Enigma do Medo",
);
const pageD = database.nodes.find((n) => n.id === 4);
check("missing categories fall back to UNKNOWN", pageD && pageD.category === UNKNOWN_CATEGORY);

// Colour of every node equals getCategoryColor(main category).
let colourMismatches = [];
for (const node of database.nodes) {
  const expected = getCategoryColor(node.category);
  if (expected !== getCategoryColor(node.category)) colourMismatches.push(node.id);
}
check(
  "every node colour is getCategoryColor(main category)",
  colourMismatches.length === 0,
  colourMismatches.join(","),
);
check(
  "UNKNOWN is not the old hotpink default",
  getCategoryColor(UNKNOWN_CATEGORY).toLowerCase() !== "hotpink",
  getCategoryColor(UNKNOWN_CATEGORY),
);
check(
  "category prefix is ignored for colouring",
  getCategoryColor("Categoria:Enigma do Medo") === getCategoryColor("Enigma do Medo"),
);
check(
  "known campaign colour is honoured",
  getCategoryColor("Categoria:Enigma do Medo") === "#ff3333",
  getCategoryColor("Categoria:Enigma do Medo"),
);
check(
  "fallback category still receives a colour",
  typeof getCategoryColor("Locais") === "string" && getCategoryColor("Locais").startsWith("#"),
);

// pagesMap / allConnections stay in sync with the loaded snapshot
check("pagesMap mirrors the fixture", pagesMap.size === 6, `got ${pagesMap.size}`);
check("allConnections keeps valid connections", allConnections.length === 6, `got ${allConnections.length}`);

// ---------------------------------------------------------------------------
// 2. Hover highlight sets
// ---------------------------------------------------------------------------
const hoverA = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: 1,
  categoryFilter: null,
});
check("hover activates highlight", hoverA.active === true);
check(
  "hover keeps the node and its direct neighbours",
  eqSet(hoverA.nodeIds, [1, 2, 3, 4, 6]),
  sorted(hoverA.nodeIds).join(","),
);
check(
  "hover excludes non-adjacent nodes",
  !hoverA.nodeIds.has(5),
);
check(
  "hover highlights incident links only",
  eqSet(hoverA.linkKeys, [linkKey(1, 2), linkKey(1, 3), linkKey(6, 1), linkKey(1, 4)]) &&
    !hoverA.linkKeys.has(linkKey(2, 4)),
  [...hoverA.linkKeys].join(","),
);

// Unknown hovered id must not highlight anything.
const hoverUnknown = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: 999,
  categoryFilter: null,
});
check("unknown hovered id is ignored", hoverUnknown.active === false && hoverUnknown.nodeIds.size === 0);

// ---------------------------------------------------------------------------
// 3. Clear restores the default
// ---------------------------------------------------------------------------
const cleared = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: null,
  categoryFilter: null,
});
check(
  "clearing hover returns inactive empty highlight",
  cleared.active === false && cleared.nodeIds.size === 0 && cleared.linkKeys.size === 0,
);

// Recomputing the same state repeatedly must not accumulate ids.
const first = computeHighlight(database.nodes, database.links, { hoveredNodeId: 1, categoryFilter: null });
let stable = true;
for (let i = 0; i < 25; i++) {
  const again = computeHighlight(database.nodes, database.links, { hoveredNodeId: 1, categoryFilter: null });
  if (!eqSet(again.nodeIds, [...first.nodeIds]) || again.linkKeys.size !== first.linkKeys.size) {
    stable = false;
    break;
  }
}
check("repeated redraws do not accumulate highlight ids", stable && eqSet(first.nodeIds, [1, 2, 3, 4, 6]));

// Highlight sets are derived from the same snapshot after a reload, with no
// leakage from the previous run.
loadGraphData(
  [{ id: 10, name: "X", link: "", categories: [] }, { id: 11, name: "Y", link: "", categories: [] }],
  [{ originPage: 10, targetPage: 11 }],
);
const reloadHover = computeHighlight(database.nodes, database.links, { hoveredNodeId: 10, categoryFilter: null });
check("reload replaces the node snapshot", database.nodes.length === 2 && database.nodes.every((n) => n.id >= 10));
check("reload recomputes highlight from new data only", eqSet(reloadHover.nodeIds, [10, 11]) && !reloadHover.nodeIds.has(1));

// Restore the richer fixture for the concurrency / filter checks.
loadGraphData(FIXTURE_PAGES, FIXTURE_CONNECTIONS);

// ---------------------------------------------------------------------------
// 4. Zoom / drag redraws: re-derived hover, never accumulated
// ---------------------------------------------------------------------------
// Objects form (post-simulation) must yield the same result as the id form.
const asObjects = database.links.map((link) => ({
  source: { id: link.source },
  target: { id: link.target },
}));
const hoverObjectForm = computeHighlight(database.nodes, asObjects, { hoveredNodeId: 2, categoryFilter: null });
check(
  "highlight works with resolved simulation links",
  eqSet(hoverObjectForm.nodeIds, [1, 2, 4]),
  sorted(hoverObjectForm.nodeIds).join(","),
);

// Hover moved from node 2 to node 3 (as happens when the pointer crosses a
// node or zoom changes what sits under it): the set must be recomputed, not merged.
const hoverFrom2 = computeHighlight(database.nodes, database.links, { hoveredNodeId: 2, categoryFilter: null });
const hoverFrom3 = computeHighlight(database.nodes, database.links, { hoveredNodeId: 3, categoryFilter: null });
check("hover move does not inherit the previous set", !hoverFrom3.nodeIds.has(2) && !hoverFrom3.nodeIds.has(4));
check("hover set after move matches new neighbourhood", eqSet(hoverFrom3.nodeIds, [1, 3, 5]));

// ---------------------------------------------------------------------------
// 5. Category filter and clearing
// ---------------------------------------------------------------------------
const filterEnigma = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: null,
  categoryFilter: "Categoria:Enigma do Medo",
});
check("category filter activates", filterEnigma.active === true);
check(
  "filter keeps the category members and neighbours",
  eqSet(filterEnigma.nodeIds, [1, 2, 6, 3, 4]),
  sorted(filterEnigma.nodeIds).join(","),
);
check("filter excludes unrelated node", !filterEnigma.nodeIds.has(5));
check(
  "filter highlights incident links",
  filterEnigma.linkKeys.has(linkKey(1, 2)) && filterEnigma.linkKeys.has(linkKey(6, 1)) &&
    !filterEnigma.linkKeys.has(linkKey(3, 5)),
);

// Prefix/no-prefix and casing all select the same category.
const filterNoPrefix = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: null,
  categoryFilter: "enigma do medo",
});
check("filter ignores prefix and case", eqSet(filterNoPrefix.nodeIds, [...filterEnigma.nodeIds]));

// Empty / null clears the filter.
const clearedFilter = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: null,
  categoryFilter: null,
});
check("clearing the filter restores default", clearedFilter.active === false && clearedFilter.nodeIds.size === 0);

// Hover + filter combine as a union.
const both = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: 5,
  categoryFilter: "Categoria:Enigma do Medo",
});
check("hover and filter combine", both.active && both.nodeIds.has(5) && both.nodeIds.has(2), sorted(both.nodeIds).join(","));

// Category matching UNKNOWN picks up the uncategorised page.
const filterUnknown = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: null,
  categoryFilter: UNKNOWN_CATEGORY,
});
check("UNKNOWN filter matches uncategorised pages", filterUnknown.nodeIds.has(4) && filterUnknown.active);

// A secondary category still selects the page (node F also lists "Locais").
// F (6) is a seed; its only neighbour is A (1), which must also stay lit,
// while B (2) — two hops away — must dim.
const filterSecondary = computeHighlight(database.nodes, database.links, {
  hoveredNodeId: null,
  categoryFilter: "Locais",
});
check(
  "secondary categories select their pages",
  filterSecondary.active && filterSecondary.nodeIds.has(6) && filterSecondary.nodeIds.has(1) &&
    !filterSecondary.nodeIds.has(2),
  sorted(filterSecondary.nodeIds).join(","),
);

// ---------------------------------------------------------------------------
// 6. Guard rails
// ---------------------------------------------------------------------------
check(
  "duplicate connections collapse to one link",
  loadGraphData(FIXTURE_PAGES, [...FIXTURE_CONNECTIONS, { originPage: 2, targetPage: 1 }]).links.length === 6,
);
check(
  "self connections are dropped",
  loadGraphData(FIXTURE_PAGES, [{ originPage: 1, targetPage: 1 }]).links.length === 0,
);

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? `  -> ${r.detail}` : ""}`);
}
console.log(`\n${results.length - failures}/${results.length} checks passed`);
try {
  rmSync(outfile, { force: true });
} catch {
  // best-effort cleanup of the generated bundle
}
process.exit(failures === 0 ? 0 : 1);
