import { useEffect, useMemo, useState } from 'react';
import { useAircraftStore } from '../store/useAircraftStore.ts';
import {
  buildLiftRibbonData,
  RibbonMeshStore,
} from './liftRibbonGeometry.ts';

/**
 * 3D Spanwise Lift Ribbon hugging the main wing's upper trailing edge.
 *
 * Geometry (span stations, local chord, trailing-edge x/z including sweep and
 * dihedral, NACA thickness) and colors are rebuilt together from the current
 * AircraftConfig + VLM output into one immutable snapshot, then applied
 * atomically through RibbonMeshStore. The store rewrites its GPU buffers in
 * place and only reallocates (with disposal) when the station count grows, so
 * rapid slider dragging neither leaks GPU memory nor can show old geometry
 * painted with a new color scale.
 */
export function LiftRibbon() {
  const config = useAircraftStore((s) => s.config);
  const output = useAircraftStore((s) => s.output);
  const colorMode = useAircraftStore((s) => s.ribbonColorMode);

  // One store per mounted ribbon; every resource it owns is released on unmount.
  const [store] = useState(() => new RibbonMeshStore());

  // Single snapshot couples geometry and colors for the current parameter set.
  const ribbonData = useMemo(
    () => buildLiftRibbonData(config, output, colorMode),
    [config, output, colorMode],
  );

  // Atomic apply; identical signatures are skipped, last snapshot always wins.
  useEffect(() => {
    store.update(ribbonData);
  }, [store, ribbonData]);

  useEffect(() => {
    return () => store.dispose();
  }, [store]);

  return (
    <group>
      <primitive object={store.ribbonMesh} />
      <primitive object={store.ridgeLine} />
      <primitive object={store.stallLine} />
    </group>
  );
}
