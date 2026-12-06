/**
 * Local, browser-free sample for the spanwise Lift Ribbon.
 *
 * Run with:  npx tsx src/scene/liftRibbon.sample.ts
 *
 * It reconstructs the ribbon for the three required scenarios and prints a
 * compact, deterministic report to the console:
 *   1. Baseline geometry  — stations, TE anchors, colors.
 *   2. Over-limit sections — which strips flash stall red + emphasis segments.
 *   3. Rapid consecutive parameter edits — last-write-wins, no mixed state.
 */

import { analyze } from '../physics/analyze.ts';
import {
  C172S_BASELINE_CONFIG,
  C172S_BASELINE_FLIGHT,
  type AircraftConfig,
} from '../physics/types.ts';
import {
  buildLiftRibbonData,
  ribbonColor,
  RibbonMeshStore,
  STALL_COLOR,
} from './liftRibbonGeometry.ts';

function fmt(v: number, digits = 3): string {
  return v.toFixed(digits);
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// 1. Baseline geometry ------------------------------------------------------
section('1. Baseline C172S geometry (ratio color scale)');
const baseOut = analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT);
const baseRibbon = buildLiftRibbonData(C172S_BASELINE_CONFIG, baseOut, 'ratio');
console.log(
  `stations=${baseRibbon.stations.length} ` +
    `(2 tip caps + ${baseOut.spanwise_y_m.length} VLM strips), ` +
    `hasStall=${baseRibbon.hasStall}`,
);
for (const idx of [0, 1, 12, 13, baseRibbon.stations.length - 1]) {
  const st = baseRibbon.stations[idx];
  const rgb = ribbonColor(st.cl, C172S_BASELINE_CONFIG.cl_max_section, 'ratio');
  console.log(
    `  y=${fmt(st.y, 2).padStart(6)} m  chord=${fmt(st.chord)} m  ` +
      `xLe=${fmt(st.xLe)} m  c_l=${fmt(st.cl)}  rgb=(${fmt(rgb[0])},${fmt(
        rgb[1],
      )},${fmt(rgb[2])})`,
  );
}

// 2. Over-limit sections ----------------------------------------------------
section('2. High-alpha stall (alpha = 18 deg) — over-limit sections');
const stallFlight = { ...C172S_BASELINE_FLIGHT, alpha_deg: 18 };
const stallOut = analyze(C172S_BASELINE_CONFIG, stallFlight);
const stallRibbon = buildLiftRibbonData(C172S_BASELINE_CONFIG, stallOut, 'ratio');
const stalled = stallRibbon.stations.filter((s) => s.stalled);
console.log(
  `max section c_l=${fmt(stallOut.max_section_cl)} vs ` +
    `c_l,max=${fmt(C172S_BASELINE_CONFIG.cl_max_section)}, ` +
    `stalled stations=${stalled.length}, ` +
    `red ridge segments=${stallRibbon.stallSegments.length / 6}`,
);
console.log(
  `stall red = (${fmt(STALL_COLOR[0])}, ${fmt(STALL_COLOR[1])}, ${fmt(
    STALL_COLOR[2],
  )})`,
);

// Same over-limit data under the absolute scale — geometry unchanged, red kept.
const absRibbon = buildLiftRibbonData(C172S_BASELINE_CONFIG, stallOut, 'absolute');
const sameGeometry =
  absRibbon.positions.every((v, i) => v === stallRibbon.positions[i]) &&
  absRibbon.ridgePoints.every((v, i) => v === stallRibbon.ridgePoints[i]);
console.log(
  `absolute-scale toggle: geometry identical=${sameGeometry}, ` +
    `stall red retained=${absRibbon.hasStall}`,
);

// 3. Rapid consecutive parameter edits --------------------------------------
section('3. Rapid consecutive edits through RibbonMeshStore (last write wins)');
const edits: AircraftConfig[] = [
  { ...C172S_BASELINE_CONFIG, span_m: 8.5 },
  { ...C172S_BASELINE_CONFIG, span_m: 20.0, sweep_qc_deg: 25, dihedral_deg: -4 },
  { ...C172S_BASELINE_CONFIG, area_m2: 24, taper_ratio: 0.3, naca_code: '0012' },
  { ...C172S_BASELINE_CONFIG, span_m: 13.1, cl_max_section: 1.1 },
  { ...C172S_BASELINE_CONFIG, x_le_root_m: 4.2, sweep_qc_deg: -8 },
];
const store = new RibbonMeshStore();
for (const cfg of edits) {
  store.update(buildLiftRibbonData(cfg, analyze(cfg, C172S_BASELINE_FLIGHT), 'ratio'));
}
const lastCfg = edits[edits.length - 1];
const lastSnapshot = buildLiftRibbonData(
  lastCfg,
  analyze(lastCfg, C172S_BASELINE_FLIGHT),
  'ratio',
);
const livePos = store.ribbonGeo.getAttribute('position')!
  .array as Float32Array;
const matchesLast = livePos.every((v, i) => v === lastSnapshot.positions[i]);
console.log(
  `updates=${store.counters.updates} rebuilds=${store.counters.rebuilds} ` +
    `capacityGrowths=${store.counters.capacityGrowths}`,
);
console.log(
  `final signature matches last edit=${
    store.lastAppliedSignature === lastSnapshot.signature
  }, live buffers hold last geometry=${matchesLast}`,
);
store.dispose();
console.log(`disposed=${store.isDisposed}, dispose calls=${store.counters.disposals}`);

console.log('\nLift ribbon sample complete.');
