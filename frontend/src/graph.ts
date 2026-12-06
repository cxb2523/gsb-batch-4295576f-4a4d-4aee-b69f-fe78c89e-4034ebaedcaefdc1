import * as d3 from "d3";
import { database, Nodes, type Link, type Node } from "./nodes-treatment";
import { getCategoryColor, UNKNOWN_CATEGORY } from "./utils/category-colors";
import {
  computeHighlight,
  linkKey,
} from "./utils/graph-highlight";
import { useEffect, useRef } from "react";

export interface GraphOptions {
  /** Called when the user clicks a node (used to open the page panel). */
  onNodeClick?: (nodeId: number) => void;
  /** Filled with the mounted controller so React can drive highlights. */
  controllerRef?: { current: GraphController | null };
}

export interface GraphController {
  /** Hover coming from outside the canvas (page panel connection list). */
  setHoveredNode(nodeId: number | null): void;
  /** Category coming from `onCategoryHover`; null clears the filter. */
  setCategoryFilter(category: string | null): void;
  locateNode(nodeId: number): void;
  destroy(): void;
}

interface LiveState {
  /** Node currently under the pointer on the canvas itself. */
  pointerNodeId: number | null;
  /** Node hovered from the page panel (takes precedence when set). */
  externalNodeId: number | null;
  /** Active category filter, normalized by the highlight computation. */
  categoryFilter: string | null;
}

const HOVER_RADIUS = 20;
const DIM_ALPHA = 0.12;
const BASE_LINK_ALPHA = 0.1;
const DIM_LINK_ALPHA = 0.04;

const controllers = new WeakMap<HTMLCanvasElement, GraphController>();

export function useGraph(options: GraphOptions = {}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const controllerRef = useRef<GraphController | null>(null);

  useEffect(() => {
    let controller: GraphController | null = null;
    let cancelled = false;

    async function init() {
      try {
        await Nodes();
      } catch (error) {
        // Keep the graph usable (empty) even when the wiki API is unreachable.
        console.error("failed to load wiki graph data", error);
      }
      if (cancelled || !canvasRef.current) return;
      controller = Graph(canvasRef.current, {
        onNodeClick: (nodeId) => optionsRef.current.onNodeClick?.(nodeId),
      });
      if (optionsRef.current.controllerRef) {
        optionsRef.current.controllerRef.current = controller;
      }
      controllerRef.current = controller;
    }

    init();

    return () => {
      cancelled = true;
      if (optionsRef.current.controllerRef) {
        optionsRef.current.controllerRef.current = null;
      }
      controllerRef.current = null;
      controller?.destroy();
      controller = null;
    };
  }, []);

  return canvasRef;
}

/** Mounts the graph on a canvas element and returns a small control surface. */
export function Graph(
  canvasElement: HTMLCanvasElement,
  options: GraphOptions = {},
): GraphController {
  const existing = controllers.get(canvasElement);
  if (existing) return existing;

  const width = window.innerWidth;
  const height = window.innerHeight;
  const mousePosition = { x: 0, y: 0 };

  const canvas = d3
    .select(canvasElement) //selecionando o canvas
    .attr("height", height)
    .attr("width", width)
    .attr("viewBox", [0, 0, width, height]);

  const context = canvasElement.getContext("2d")!;
  let transform = d3.zoomIdentity;

  const centerX = width / 2;
  const centerY = height / 2;

  const live: LiveState = {
    pointerNodeId: null,
    externalNodeId: null,
    categoryFilter: null,
  };

  let pointerScreen: { x: number; y: number } | null = null;

  const simulation = d3 //criando a simulação
    .forceSimulation(database.nodes) //definindo o dataset da simulação
    .force("charge", d3.forceManyBody().strength(-50)) //repulsão entre os nós
    .force("center", d3.forceCenter(centerX, centerY).strength(0.1)) //atração para o centro
    .force(
      "link",
      d3
        .forceLink<Node, Link>(database.links)
        .id((n) => n.id)
        .distance(30),
    )
    .force("mouse", forceMouse)
    .force("radial", d3.forceRadial(0, centerX, centerY).strength(0.09))
    .alphaTarget(0.05); //nao sabemos nao faz sentido.......,,..,.
  simulation.stop();

  /** Node id that drives the current highlight (panel hover wins). */
  function effectiveHoveredNodeId(): number | null {
    return live.externalNodeId ?? live.pointerNodeId;
  }

  /** Recomputes the canvas hover from the last pointer position. */
  function updatePointerHover(): boolean {
    if (!pointerScreen) return false;
    const tx = transform.invertX(pointerScreen.x);
    const ty = transform.invertY(pointerScreen.y);
    const found = simulation.find(tx, ty, HOVER_RADIUS);
    const nextId = found ? found.id : null;
    const changed = live.pointerNodeId !== nextId;
    live.pointerNodeId = nextId;
    return changed;
  }

  function draw() {
    // The highlight sets are always derived from the current node/link
    // snapshot plus the current interaction state. They are never mutated,
    // so repeated redraws cannot accumulate stale ids.
    const highlight = computeHighlight(database.nodes, database.links, {
      hoveredNodeId: effectiveHoveredNodeId(),
      categoryFilter: live.categoryFilter,
    });
    const hoveredId = effectiveHoveredNodeId();

    context.save();
    context.lineCap = "round";
    context.clearRect(0, 0, width, height); // Limpa a tela
    context.translate(transform.x, transform.y); // Aplica Zoom (X e Y)
    context.scale(transform.k, transform.k); // Aplica Zoom (Escala)

    // 1. Desenha todas as Linhas (Links) com opacidade baixa
    context.beginPath();
    context.strokeStyle = "#ffffff";
    context.lineWidth = 0.5; // Linhas mais finas
    context.globalAlpha = highlight.active ? DIM_LINK_ALPHA : BASE_LINK_ALPHA;
    database.links.forEach((link) => {
      const source = link.source as unknown as Node;
      const target = link.target as unknown as Node;
      context.moveTo(source.x!, source.y!);
      context.lineTo(target.x!, target.y!);
    });
    context.stroke();

    // 2. Se tiver hover/filtro, destaca as conexões relevantes
    if (highlight.active) {
      context.beginPath();
      context.strokeStyle = "#ffffff";
      context.lineWidth = 1.5;
      context.globalAlpha = 1; // Opacidade total para destaque
      database.links.forEach((link) => {
        const source = link.source as unknown as Node;
        const target = link.target as unknown as Node;
        if (highlight.linkKeys.has(linkKey(source.id, target.id))) {
          context.moveTo(source.x!, source.y!);
          context.lineTo(target.x!, target.y!);
        }
      });
      context.stroke();
    }

    // 3. Desenha as Bolinhas (Nodes) com a cor da categoria principal
    database.nodes.forEach((node) => {
      const highlighted = !highlight.active || highlight.nodeIds.has(node.id);
      const isHovered = highlight.active && node.id === hoveredId;

      context.beginPath();
      context.globalAlpha = highlighted ? 1 : DIM_ALPHA;
      context.fillStyle = getCategoryColor(node.category ?? UNKNOWN_CATEGORY); // Cor por categoria

      if (isHovered) {
        context.lineWidth = 2;
        context.strokeStyle = "#ffffff";
        context.arc(node.x!, node.y!, 7, 0, 2 * Math.PI); // Maior
        context.fill();
        context.stroke();
      } else {
        context.arc(node.x!, node.y!, highlighted ? 5 : 4, 0, 2 * Math.PI);
        context.fill();
      }
    });

    context.restore();
  }

  function forceMouse(alpha: number) {
    const mouseX = mousePosition.x;
    const mouseY = mousePosition.y;
    database.nodes.forEach((node) => {
      const dx = node.x! - mouseX;
      const dy = node.y! - mouseY;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (distance > 0 && distance < 150) {
        const force = ((150 - distance) / 150) * alpha * 2; // Força de repulsão
        node.vx! += (dx / distance) * force;
        node.vy! += (dy / distance) * force;
      }
    });
  }

  const zoomBehavior = d3
    .zoom<HTMLCanvasElement, unknown>()
    .scaleExtent([0.1, 10])
    .on("zoom", (event) => {
      transform = event.transform;
      // The node under the cursor can change with zoom; re-derive the hover
      // from the last known pointer position before repainting.
      updatePointerHover();
      draw(); // Redesenha ao dar zoom
    });

  canvas.call(
    d3
      .drag<HTMLCanvasElement, unknown>()
      .container(canvasElement)
      .subject((event) => {
        // Como não existem elementos individuais, o D3 busca o nó mais próximo do clique
        return simulation.find(
          transform.invertX(event.x),
          transform.invertY(event.y),
          40,
        ); // Increased radius to 40
      })
      .on("start", dragstarted)
      .on("drag", dragged)
      .on("end", dragended),
  );

  canvas.call(zoomBehavior);

  canvas.on("mousemove", mousemove);
  canvas.on("mouseout", mouseout);
  canvas.on("click", clicked);

  function readPointer(event: MouseEvent | PointerEvent) {
    const [x, y] = d3.pointer(event, canvasElement);
    pointerScreen = { x, y };
    return [transform.invertX(x), transform.invertY(y)] as const;
  }

  function mousemove(event: MouseEvent) {
    const [tx, ty] = readPointer(event);

    mousePosition.x = tx;
    mousePosition.y = ty;

    // Check for hover
    const found = simulation.find(tx, ty, HOVER_RADIUS);
    const newHoverId = found ? found.id : null;
    if (live.pointerNodeId !== newHoverId) {
      live.pointerNodeId = newHoverId;
      draw();
    }

    // Restart simulation to make sure the force applies if it has cooled down
    simulation.alphaTarget(0.3).restart();
  }

  function mouseout() {
    // Move mouse position far away so force doesn't apply
    mousePosition.x = -10000;
    mousePosition.y = -10000;
    pointerScreen = null;

    if (live.pointerNodeId !== null) {
      live.pointerNodeId = null;
      draw();
    }

    simulation.alphaTarget(0.05); // Return to low alpha target
  }

  let pointerDown: { x: number; y: number } | null = null;

  function clicked(event: MouseEvent) {
    if (pointerDown) {
      const dx = event.clientX - pointerDown.x;
      const dy = event.clientY - pointerDown.y;
      if (Math.hypot(dx, dy) > 4) {
        // Treat as a pan/drag, not a click on the graph.
        return;
      }
    }
    const [tx, ty] = d3.pointer(event, canvasElement);
    const node = simulation.find(
      transform.invertX(tx),
      transform.invertY(ty),
      15,
    );
    if (node && options.onNodeClick) options.onNodeClick(node.id);
  }

  canvas.on("pointerdown", (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
  });

  function dragstarted(
    event: d3.D3DragEvent<HTMLCanvasElement, undefined, Node>,
  ) {
    if (!event.subject) return;
    if (!event.active) simulation.alphaTarget(0.3).restart();
    event.subject.fx = event.subject.x;
    event.subject.fy = event.subject.y;
    // The pointer is on the dragged node while the gesture is active.
    pointerScreen = { x: event.x, y: event.y };
    live.pointerNodeId = event.subject.id;
    draw();
  }

  function dragged(event: d3.D3DragEvent<HTMLCanvasElement, undefined, Node>) {
    if (!event.subject) return;
    // Drag event coordinates are screen/container relative; convert them back
    // to graph space so dragging stays accurate under zoom.
    event.subject.fx = transform.invertX(event.x);
    event.subject.fy = transform.invertY(event.y);
    pointerScreen = { x: event.x, y: event.y };
  }

  function dragended(
    event: d3.D3DragEvent<HTMLCanvasElement, undefined, Node>,
  ) {
    if (!event.subject) return;
    if (!event.active) simulation.alphaTarget(0);
    event.subject.fx = null;
    event.subject.fy = null;
    // The node moved during the drag, so the hover set must be re-derived
    // from the pointer position instead of keeping drag-start ids.
    if (event.sourceEvent) {
      const [x, y] = d3.pointer(event.sourceEvent, canvasElement);
      pointerScreen = { x, y };
    } else if (event.x != null && event.y != null) {
      pointerScreen = { x: event.x, y: event.y };
    }
    updatePointerHover();
    draw();
  }

  const controller: GraphController = {
    setHoveredNode(nodeId) {
      if (live.externalNodeId === nodeId) return;
      live.externalNodeId = nodeId;
      draw();
    },
    setCategoryFilter(category) {
      const next = category && category.trim() ? category.trim() : null;
      if (live.categoryFilter === next) return;
      live.categoryFilter = next;
      draw();
    },
    locateNode(nodeId) {
      const node = database.nodes.find((candidate) => candidate.id === nodeId);
      if (!node || node.x == null || node.y == null) return;
      const k = Math.max(transform.k, 1.5);
      const next = d3.zoomIdentity
        .translate(width / 2 - node.x * k, height / 2 - node.y * k)
        .scale(k);
      canvas.call(zoomBehavior.transform, next);
    },
    destroy() {
      simulation.stop();
      canvas.on("mousemove", null);
      canvas.on("mouseout", null);
      canvas.on("click", null);
      canvas.on("pointerdown", null);
      canvas.on(".zoom", null);
      canvas.on(".drag", null);
      canvas.on("tick", null);
      controllers.delete(canvasElement);
    },
  };

  // The highlight computation is exported separately (utils/graph-highlight)
  // so it can be verified with local page/connection fixtures.

  controllers.set(canvasElement, controller);
  simulation.on("tick", draw);
  simulation.alphaTarget(0.05).restart();
  draw();

  return controller;
}
