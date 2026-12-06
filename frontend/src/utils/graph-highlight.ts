import { normalizeCategory, UNKNOWN_CATEGORY } from "./category-colors";

/** Minimal node shape needed to derive highlight sets. */
export interface HighlightNode {
  id: number;
  /** Main category (first entry of the page's categories). */
  category?: string;
  /** All categories, when available; used to match secondary categories. */
  categories?: string[];
}

/**
 * A link's endpoints can be plain ids (before the d3 simulation runs) or
 * Node objects with an id (after `forceLink` resolves them).
 */
export interface HighlightLink {
  source: number | { id: number };
  target: number | { id: number };
}

export interface GraphHighlightState {
  hoveredNodeId: number | null;
  categoryFilter: string | null;
}

export interface GraphHighlight {
  /** Whether any highlight (hover or category filter) is in effect. */
  active: boolean;
  /** Nodes that must stay fully opaque. */
  nodeIds: Set<number>;
  /** Links that must stay fully opaque, keyed by unordered id pair. */
  linkKeys: Set<string>;
}

export function endpointId(endpoint: HighlightLink["source"]): number {
  return typeof endpoint === "number" ? endpoint : endpoint.id;
}

/** Stable, order-independent key for a link. */
export function linkKey(a: number, b: number): string {
  return a <= b ? `${a}:${b}` : `${b}:${a}`;
}

export function linkIds(link: HighlightLink): [number, number] {
  return [endpointId(link.source), endpointId(link.target)];
}

function buildAdjacency(
  links: HighlightLink[],
): Map<number, Set<number>> {
  const adjacency = new Map<number, Set<number>>();
  const addEdge = (from: number, to: number) => {
    let neighbors = adjacency.get(from);
    if (!neighbors) {
      neighbors = new Set<number>();
      adjacency.set(from, neighbors);
    }
    neighbors.add(to);
  };

  for (const link of links) {
    const [source, target] = linkIds(link);
    if (source === target) continue;
    addEdge(source, target);
    addEdge(target, source);
  }
  return adjacency;
}

function nodeMatchesCategory(node: HighlightNode, filter: string): boolean {
  const main = normalizeCategory(node.category ?? UNKNOWN_CATEGORY);
  if (main === filter) return true;
  // A node "belongs to" the category when any of its categories matches,
  // even if it is not the main (colouring) category.
  return (node.categories ?? []).some(
    (category) => normalizeCategory(category) === filter,
  );
}

/**
 * Derives the highlight sets from the complete node/link snapshot.
 *
 * The function is pure: every call starts from empty sets, so redraws (zoom,
 * drag, tick) can never accumulate stale highlights. Hover and category
 * filter are combined as a union when both are active.
 */
export function computeHighlight(
  nodes: HighlightNode[],
  links: HighlightLink[],
  state: GraphHighlightState,
): GraphHighlight {
  const filterCategory = state.categoryFilter?.trim()
    ? normalizeCategory(state.categoryFilter)
    : null;

  const nodeIds = new Set<number>();
  const linkKeys = new Set<string>();

  const hoveredNodeId =
    state.hoveredNodeId !== null &&
    nodes.some((node) => node.id === state.hoveredNodeId)
      ? state.hoveredNodeId
      : null;

  const active = hoveredNodeId !== null || filterCategory !== null;
  if (!active) {
    return { active: false, nodeIds, linkKeys };
  }

  // "Seeds" are the directly hovered node and every node belonging to the
  // category filter. Highlight is seeds plus their direct neighbours.
  const seeds = new Set<number>();
  if (hoveredNodeId !== null) seeds.add(hoveredNodeId);
  if (filterCategory !== null) {
    for (const node of nodes) {
      if (nodeMatchesCategory(node, filterCategory)) {
        seeds.add(node.id);
      }
    }
  }

  const adjacency = buildAdjacency(links);
  for (const seed of seeds) {
    nodeIds.add(seed);
    for (const neighbor of adjacency.get(seed) ?? []) {
      nodeIds.add(neighbor);
    }
  }

  // Mirrors the existing hover behaviour: a link is highlighted when it is
  // incident to a seed node.
  for (const link of links) {
    const [source, target] = linkIds(link);
    if (seeds.has(source) || seeds.has(target)) {
      linkKeys.add(linkKey(source, target));
    }
  }

  return { active: true, nodeIds, linkKeys };
}
