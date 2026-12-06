import { useCallback, useRef } from "react";
import { useGraph, type GraphController } from "../graph";
import { usePagePanel } from "../hooks/usePagePanel";
import { PagePanel } from "./PagePanel";

export function Graph() {
  const controllerRef = useRef<GraphController | null>(null);
  const { selectedPage, pageConnections, isOpen, openPage, closePage } =
    usePagePanel();

  const canvasRef = useGraph({
    onNodeClick: openPage,
    controllerRef,
  });

  const handleConnectionHover = useCallback((nodeId: number | null) => {
    controllerRef.current?.setHoveredNode(nodeId);
  }, []);

  const handleCategoryHover = useCallback((category: string | null) => {
    controllerRef.current?.setCategoryFilter(category);
  }, []);

  const clearHighlights = useCallback(() => {
    controllerRef.current?.setHoveredNode(null);
    controllerRef.current?.setCategoryFilter(null);
  }, []);

  return (
    <>
      <canvas
        ref={canvasRef}
        style={{
          width: "100vw",
          height: "100vh",
          display: "block",
          backgroundColor: "#1a1a1a",
        }}
      />
      <PagePanel
        page={selectedPage}
        connections={pageConnections}
        isOpen={isOpen}
        onClose={() => {
          // Closing the panel must not leave a stale hover/filter behind.
          clearHighlights();
          closePage();
        }}
        onConnectionHover={handleConnectionHover}
        onCategoryHover={handleCategoryHover}
        onConnectionClick={(nodeId) => {
          clearHighlights();
          controllerRef.current?.locateNode(nodeId);
          openPage(nodeId);
        }}
        zIndex={20}
        onFocus={() => {}}
      />
    </>
  );
}
