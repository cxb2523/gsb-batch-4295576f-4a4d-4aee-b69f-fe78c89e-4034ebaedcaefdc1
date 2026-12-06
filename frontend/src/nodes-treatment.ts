import * as d3 from "d3";
import { WikiAPI } from "./api/wiki-api";
import type { connections, page } from "./dtos/wiki-types";
import { UNKNOWN_CATEGORY } from "./utils/category-colors";

export interface Node extends d3.SimulationNodeDatum {
  //cada bolinha
  id: number;
  name: string;
  /** Main category of the page (first item of `categories`), or UNKNOWN. */
  category: string;
  /** Every category of the page (used when filtering by category). */
  categories: string[];
}
export interface Link extends d3.SimulationLinkDatum<Node> {
  //cada conexão
  source: number;
  target: number;
}

export interface Database {
  nodes: Node[];
  links: Link[];
}

export const database: Database = {
  nodes: [],
  links: [],
};

/** Pages indexed by id, used by the page panel to resolve connections. */
export const pagesMap = new Map<number, page>();

/** Raw connections as returned by the API (start/target page ids). */
export const allConnections: connections[] = [];

/**
 * Main category of a page: the first item of `categories`, falling back to
 * UNKNOWN when the list is missing/empty.
 */
export function getMainCategory(wikiPage: Pick<page, "categories">): string {
  const first = wikiPage?.categories?.[0]?.trim();
  return first ? first : UNKNOWN_CATEGORY;
}

/**
 * Rebuilds the graph database from a page/connection snapshot.
 *
 * Everything is derived from the same input in a single pass so repeated
 * calls never accumulate stale nodes or links: previous data is discarded
 * before the new snapshot is written.
 */
export function loadGraphData(
  wikiPages: page[],
  connectionList: connections[],
): Database {
  const uniquePages = new Map<number, page>();
  for (const wikiPage of Array.isArray(wikiPages) ? wikiPages : []) {
    if (wikiPage && typeof wikiPage.id === "number" && !uniquePages.has(wikiPage.id)) {
      uniquePages.set(wikiPage.id, wikiPage);
    }
  }

  pagesMap.clear();
  for (const [id, wikiPage] of uniquePages) {
    pagesMap.set(id, wikiPage);
  }

  allConnections.length = 0;
  for (const connection of Array.isArray(connectionList) ? connectionList : []) {
    if (!connection) continue;
    const { originPage, targetPage } = connection;
    if (!pagesMap.has(originPage) || !pagesMap.has(targetPage)) continue;
    if (originPage === targetPage) continue;
    allConnections.push({ originPage, targetPage });
  }

  database.nodes.length = 0;
  for (const [id, wikiPage] of pagesMap) {
    database.nodes.push({
      id,
      name: wikiPage.name,
      category: getMainCategory(wikiPage),
      categories: Array.isArray(wikiPage.categories) ? [...wikiPage.categories] : [],
    });
  }

  database.links.length = 0;
  const seenLinks = new Set<string>();
  for (const { originPage, targetPage } of allConnections) {
    const key = originPage < targetPage
      ? `${originPage}:${targetPage}`
      : `${targetPage}:${originPage}`;
    if (seenLinks.has(key)) continue;
    seenLinks.add(key);
    database.links.push({ source: originPage, target: targetPage });
  }

  return database;
}

export async function Nodes() {
  const [wikiPages, connectionList] = await Promise.all([
    WikiAPI.getAllPages(),
    WikiAPI.getConnections(),
  ]);
  loadGraphData(wikiPages ?? [], connectionList ?? []);
}
