import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { analyze } from '../physics/analyze.ts';
import { wingDerived } from '../physics/empirical.ts';
import {
  C172S_BASELINE_CONFIG,
  C172S_BASELINE_FLIGHT,
  type AircraftConfig,
} from '../physics/types.ts';
import { evalNaca4AtXi, parseNaca4Code } from './naca.ts';
import {
  ABSOLUTE_CL_SCALE_MAX,
  buildLiftRibbonData,
  ribbonColor,
  RibbonMeshStore,
  STALL_COLOR,
} from './liftRibbonGeometry.ts';

function approx(a: number, b: number, tol = 1e-6): boolean {
  return Math.abs(a - b) <= tol;
}

/** Read a vertex's xyz triple out of an interleaved Float32Array. */
function vertex(arr: Float32Array, index: number): [number, number, number] {
  const i = index * 3;
  return [arr[i], arr[i + 1], arr[i + 2]];
}

function rgbVertex(arr: Float32Array, index: number): [number, number, number] {
  return vertex(arr, index);
}

/** Recompute the expected upper-skin trailing-edge anchor for a station. */
function expectedTeAnchor(
  config: AircraftConfig,
  eta: number,
  chord: number,
): [number, number] {
  const wd = wingDerived(config);
  const { m, p, t } = parseNaca4Code(config.naca_code, config.thickness_ratio);
  const skin = evalNaca4AtXi(0.985, m, p, t);
  const xLe = config.x_le_root_m + eta * (wd.x_le_tip - config.x_le_root_m);
  return [xLe + skin.upper.x * chord, eta * wd.z_tip + skin.upper.z * chord];
}

describe('Lift Ribbon — baseline geometry rebuild', () => {
  const output = analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT);
  const data = buildLiftRibbonData(C172S_BASELINE_CONFIG, output, 'ratio');
  const wd = wingDerived(C172S_BASELINE_CONFIG);
  const halfSpan = C172S_BASELINE_CONFIG.span_m * 0.5;

  it('covers the full current span with two tip caps around all VLM strips', () => {
    expect(data.stations).toHaveLength(output.spanwise_y_m.length + 2);
    expect(data.stations[0].y).toBeCloseTo(-halfSpan, 8);
    expect(data.stations[data.stations.length - 1].y).toBeCloseTo(halfSpan, 8);
    // Interior station y values match the VLM solver output one-for-one.
    for (let i = 0; i < output.spanwise_y_m.length; i++) {
      expect(data.stations[i + 1].y).toBeCloseTo(output.spanwise_y_m[i], 8);
      expect(data.stations[i + 1].chord).toBeCloseTo(output.spanwise_chord_m[i], 8);
      expect(data.stations[i + 1].cl).toBeCloseTo(output.spanwise_cl[i], 8);
    }
  });

  it('places every base vertex on the NACA upper trailing-edge skin of the current wing', () => {
    data.stations.forEach((st, i) => {
      const [ex, ez] = expectedTeAnchor(C172S_BASELINE_CONFIG, st.eta, st.chord);
      const [x, y, z] = vertex(data.positions, i * 2);
      // Positions are stored as Float32 for the GPU -> ~1e-7 absolute precision.
      expect(x).toBeCloseTo(ex, 6);
      expect(y).toBeCloseTo(st.y, 6);
      expect(z).toBeCloseTo(ez, 6);
    });
  });

  it('makes the ridge height track the local section c_l', () => {
    data.stations.forEach((st, i) => {
      const [, , zBase] = vertex(data.positions, i * 2);
      const [, , zTop] = vertex(data.positions, i * 2 + 1);
      expect(zTop - zBase).toBeCloseTo(0.95 * st.cl, 6);
    });
  });

  it('follows sweep and dihedral at the wingtip stations', () => {
    const tip = data.stations[data.stations.length - 1];
    expect(tip.xLe).toBeCloseTo(wd.x_le_tip, 8);
    expect(tip.chord).toBeCloseTo(wd.c_t, 8);
    const [, , zBase] = vertex(data.positions, (data.stations.length - 1) * 2);
    const [, ez] = expectedTeAnchor(C172S_BASELINE_CONFIG, 1, wd.c_t);
    expect(zBase).toBeCloseTo(ez, 6);
  });

  it('rebuilds span, chord, TE position, and dihedral when geometry parameters change', () => {
    const config2: AircraftConfig = {
      ...C172S_BASELINE_CONFIG,
      span_m: 14.2,
      area_m2: 18.4,
      taper_ratio: 0.45,
      sweep_qc_deg: 12,
      dihedral_deg: 6,
      naca_code: '4412',
      thickness_ratio: 0.15,
    };
    const out2 = analyze(config2, C172S_BASELINE_FLIGHT);
    const d2 = buildLiftRibbonData(config2, out2, 'ratio');
    const wd2 = wingDerived(config2);
    const half2 = config2.span_m * 0.5;

    // No residual old geometry: tip stations sit at the NEW half span.
    expect(d2.stations[0].y).toBeCloseTo(-half2, 8);
    expect(d2.stations[d2.stations.length - 1].y).toBeCloseTo(half2, 8);

    d2.stations.forEach((st, i) => {
      const [ex, ez] = expectedTeAnchor(config2, st.eta, st.chord);
      const [x, , z] = vertex(d2.positions, i * 2);
      expect(x).toBeCloseTo(ex, 6);
      expect(z).toBeCloseTo(ez, 6);
    });

    // Swept/dihedral tip must differ from the straight baseline tip.
    expect(wd2.x_le_tip).not.toBeCloseTo(wd.x_le_tip, 4);
    expect(Math.abs(wd2.z_tip)).toBeGreaterThan(Math.abs(wd.z_tip) + 0.1);
    // Thicker NACA section lifts the skin anchor above the baseline anchor.
    const baseTip = data.stations[data.stations.length - 1];
    const [, baseZ0] = expectedTeAnchor(C172S_BASELINE_CONFIG, 1, baseTip.chord);
    const [, baseZ1] = expectedTeAnchor(config2, 1, d2.stations[d2.stations.length - 1].chord);
    expect(baseZ1).toBeGreaterThan(baseZ0);
  });

  it('produces no stall segments or stall flags at the benign baseline', () => {
    expect(data.hasStall).toBe(false);
    expect(data.stallSegments).toHaveLength(0);
    expect(data.stations.every((s) => !s.stalled)).toBe(true);
  });
});

describe('Lift Ribbon — over-limit (stall) sections', () => {
  const stallFlight = { ...C172S_BASELINE_FLIGHT, alpha_deg: 18 };
  const output = analyze(C172S_BASELINE_CONFIG, stallFlight);
  const data = buildLiftRibbonData(C172S_BASELINE_CONFIG, output, 'ratio');
  const clMax = C172S_BASELINE_CONFIG.cl_max_section;

  it('flags exactly the sections at/above cl_max_section', () => {
    expect(output.is_stalled).toBe(true);
    const stalledCount = output.spanwise_cl.filter((c) => c >= clMax).length;
    expect(stalledCount).toBeGreaterThan(0);
    expect(data.stations.filter((s) => s.stalled)).toHaveLength(stalledCount);
    expect(data.hasStall).toBe(true);
  });

  it('paints over-limit sections with a discrete stall red distinct from the ramp', () => {
    const justBelow: [number, number, number] = [0, 0, 0];
    ribbonColor(clMax - 0.001, clMax, 'ratio', justBelow);
    const atLimit: [number, number, number] = [0, 0, 0];
    ribbonColor(clMax, clMax, 'ratio', atLimit);

    expect(atLimit).toEqual([...STALL_COLOR]);
    // Hard discontinuity: the color jumps instead of smoothly reaching red.
    const jump = Math.hypot(
      atLimit[0] - justBelow[0],
      atLimit[1] - justBelow[1],
      atLimit[2] - justBelow[2],
    );
    expect(jump).toBeGreaterThan(0.2);

    // Both ribbon vertices (dimmer base + bright ridge) of a stalled strip are red family.
    const stalledIdx = data.stations.findIndex((s) => s.stalled);
    expect(stalledIdx).toBeGreaterThan(-1);
    const base = rgbVertex(data.colors, stalledIdx * 2);
    const ridge = rgbVertex(data.colors, stalledIdx * 2 + 1);
    expect(ridge[0]).toBeCloseTo(STALL_COLOR[0], 6);
    expect(ridge[1]).toBeCloseTo(STALL_COLOR[1], 6);
    expect(ridge[2]).toBeCloseTo(STALL_COLOR[2], 6);
    expect(base[0]).toBeCloseTo(STALL_COLOR[0] * 0.75, 6);
  });

  it('emits red ridge emphasis segments covering every stalled strip', () => {
    // Each adjacent pair touching a stalled station contributes one segment (6 floats).
    let expectedSegments = 0;
    for (let i = 0; i < data.stations.length - 1; i++) {
      if (data.stations[i].stalled || data.stations[i + 1].stalled) {
        expectedSegments++;
      }
    }
    expect(data.stallSegments.length / 6).toBe(expectedSegments);
    expect(expectedSegments).toBeGreaterThan(0);
  });

  it('keeps stall red in absolute scale while re-grading all other sections', () => {
    const absolute = buildLiftRibbonData(C172S_BASELINE_CONFIG, output, 'absolute');
    const stalledIdx = absolute.stations.findIndex((s) => s.stalled);
    const ridge = rgbVertex(absolute.colors, stalledIdx * 2 + 1);
    expect(ridge[0]).toBeCloseTo(STALL_COLOR[0], 6);
    expect(ridge[1]).toBeCloseTo(STALL_COLOR[1], 6);
    expect(ridge[2]).toBeCloseTo(STALL_COLOR[2], 6);

    // A safely sub-limit section must look different between the two scales.
    const safeIdx = absolute.stations.findIndex((s) => !s.stalled && s.cl > 0.05);
    const ratioSafe = rgbVertex(data.colors, safeIdx * 2 + 1);
    const absSafe = rgbVertex(absolute.colors, safeIdx * 2 + 1);
    expect(approx(ratioSafe[0], absSafe[0])).toBe(false);
  });
});

describe('Lift Ribbon — color scales and legend sync', () => {
  const output = analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT);
  const clMax = C172S_BASELINE_CONFIG.cl_max_section;

  it('ratio mode maps c_l/cl_max_section, absolute mode maps raw c_l', () => {
    const cl = 0.4 * clMax;
    const ratioColor = ribbonColor(cl, clMax, 'ratio');
    const absColor = ribbonColor(cl, clMax, 'absolute');
    // Same physical section, different normalized positions on the ramps.
    expect(ratioColor).not.toEqual(absColor);

    // Absolute ramp saturates at its fixed scale maximum.
    const top = ribbonColor(ABSOLUTE_CL_SCALE_MAX, clMax, 'absolute');
    const beyond = ribbonColor(ABSOLUTE_CL_SCALE_MAX + 0.5, clMax, 'absolute');
    expect(beyond).toEqual(top);

    // Negative/zero lift maps to the bottom of either ramp, never NaN.
    const zero = ribbonColor(0, clMax, 'ratio');
    expect(zero.every(Number.isFinite)).toBe(true);
  });

  it('changes ONLY colors (not geometry) when the color mode is toggled', () => {
    const ratio = buildLiftRibbonData(C172S_BASELINE_CONFIG, output, 'ratio');
    const absolute = buildLiftRibbonData(C172S_BASELINE_CONFIG, output, 'absolute');
    expect(Array.from(ratio.positions)).toEqual(Array.from(absolute.positions));
    expect(Array.from(ratio.ridgePoints)).toEqual(Array.from(absolute.ridgePoints));
    expect(Array.from(ratio.colors)).not.toEqual(Array.from(absolute.colors));
    expect(ratio.signature).not.toBe(absolute.signature);
  });
});

describe('Lift Ribbon — rapid consecutive parameter changes', () => {
  const variants: AircraftConfig[] = [
    { ...C172S_BASELINE_CONFIG, span_m: 8.5 },
    { ...C172S_BASELINE_CONFIG, span_m: 20.0, sweep_qc_deg: 25, dihedral_deg: -4 },
    { ...C172S_BASELINE_CONFIG, area_m2: 24, taper_ratio: 0.3, naca_code: '0012' },
    { ...C172S_BASELINE_CONFIG, span_m: 13.1, cl_max_section: 1.1 },
    { ...C172S_BASELINE_CONFIG, x_le_root_m: 4.2, sweep_qc_deg: -8 },
  ];

  it('the final displayed ribbon always matches the last parameter set', () => {
    const store = new RibbonMeshStore();
    const snapshots = variants.map((cfg) =>
      buildLiftRibbonData(cfg, analyze(cfg, C172S_BASELINE_FLIGHT), 'ratio'),
    );

    // Fire every rebuild in one synchronous burst, like queued slider events.
    for (const snap of snapshots) {
      store.update(snap);
    }
    const last = snapshots[snapshots.length - 1];
    expect(store.lastAppliedSignature).toBe(last.signature);

    // The live GPU buffers hold the LAST geometry, vertex for vertex.
    const pos = store.ribbonGeo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < last.positions.length; i++) {
      expect((pos.array as Float32Array)[i]).toBeCloseTo(last.positions[i], 8);
    }
    const col = store.ribbonGeo.getAttribute('color') as THREE.BufferAttribute;
    for (let i = 0; i < last.colors.length; i++) {
      expect((col.array as Float32Array)[i]).toBeCloseTo(last.colors[i], 8);
    }
    store.dispose();
  });

  it('never mixes old geometry with a new color scale after interleaved updates', () => {
    const store = new RibbonMeshStore();
    const cfg = variants[1];
    const out = analyze(cfg, C172S_BASELINE_FLIGHT);
    const ratioSnap = buildLiftRibbonData(cfg, out, 'ratio');
    const absSnap = buildLiftRibbonData(cfg, out, 'absolute');

    // Burst: geometry change -> ratio -> absolute -> another geometry -> absolute.
    store.update(buildLiftRibbonData(variants[0], analyze(variants[0], C172S_BASELINE_FLIGHT), 'ratio'));
    store.update(ratioSnap);
    store.update(absSnap);
    store.update(buildLiftRibbonData(variants[3], analyze(variants[3], C172S_BASELINE_FLIGHT), 'ratio'));
    store.update(absSnap);

    expect(store.lastAppliedSignature).toBe(absSnap.signature);
    const pos = store.ribbonGeo.getAttribute('position') as THREE.BufferAttribute;
    const col = store.ribbonGeo.getAttribute('color') as THREE.BufferAttribute;
    for (let i = 0; i < absSnap.positions.length; i++) {
      expect((pos.array as Float32Array)[i]).toBeCloseTo(absSnap.positions[i], 8);
      expect((col.array as Float32Array)[i]).toBeCloseTo(absSnap.colors[i], 8);
    }
    store.dispose();
  });

  it('skips stale duplicate snapshots but still applies later distinct ones', () => {
    const store = new RibbonMeshStore();
    const snapA = buildLiftRibbonData(
      variants[0],
      analyze(variants[0], C172S_BASELINE_FLIGHT),
      'ratio',
    );
    const snapB = buildLiftRibbonData(
      variants[1],
      analyze(variants[1], C172S_BASELINE_FLIGHT),
      'ratio',
    );
    expect(store.update(snapA)).toBe(true);
    expect(store.update(snapA)).toBe(false); // identical -> skipped
    expect(store.update(snapB)).toBe(true);
    expect(store.lastAppliedSignature).toBe(snapB.signature);
    expect(store.counters.rebuilds).toBe(2);
    store.dispose();
  });
});

describe('Lift Ribbon — GPU resource reuse and disposal', () => {
  it('reuses buffers in place across many slider updates without unbounded growth', () => {
    const store = new RibbonMeshStore();
    const initialCapacity = store.stationCapacity;
    expect(initialCapacity).toBe(0);

    for (let span = 6; span <= 24; span += 0.5) {
      const cfg = { ...C172S_BASELINE_CONFIG, span_m: span };
      store.update(buildLiftRibbonData(cfg, analyze(cfg, C172S_BASELINE_FLIGHT), 'ratio'));
    }
    // VLM strip count is resolution-fixed, so station count never changes:
    // exactly one allocation is ever needed and it is reused thereafter.
    expect(store.counters.capacityGrowths).toBe(1);
    expect(store.stationCapacity).toBe(
      2 * 12 + 2, // 12 strips per half-wing + two tip caps
    );
    expect(store.counters.rebuilds).toBeGreaterThan(30);

    store.dispose();
    expect(store.isDisposed).toBe(true);
    expect(() =>
      store.update(
        buildLiftRibbonData(
          C172S_BASELINE_CONFIG,
          analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT),
          'ratio',
        ),
      ),
    ).toThrow(/dispose/);
  });

  it('reallocates (and disposes old buffers) only when station count grows', () => {
    const store = new RibbonMeshStore();
    const normal = buildLiftRibbonData(
      C172S_BASELINE_CONFIG,
      analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT),
      'ratio',
    );
    store.update(normal);
    const geoBefore = store.ribbonGeo;
    const posAttrBefore = geoBefore.getAttribute('position');

    // Simulate a higher-resolution solver output (more strips -> more stations).
    const denserOutput = analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT);
    const doubledY = [...denserOutput.spanwise_y_m, ...denserOutput.spanwise_y_m.map((y) => y * 0.5)];
    const doubledCl = [...denserOutput.spanwise_cl, ...denserOutput.spanwise_cl];
    const doubledChord = [...denserOutput.spanwise_chord_m, ...denserOutput.spanwise_chord_m];
    const denseOutput = {
      ...denserOutput,
      spanwise_y_m: doubledY.sort((a, b) => a - b),
      spanwise_cl: doubledCl,
      spanwise_chord_m: doubledChord,
    };
    const dense = buildLiftRibbonData(C172S_BASELINE_CONFIG, denseOutput, 'ratio');
    let disposed = false;
    (posAttrBefore as THREE.BufferAttribute).addEventListener('dispose', () => {
      disposed = true;
    });
    store.update(dense);

    expect(disposed).toBe(true);
    expect(store.counters.capacityGrowths).toBe(2);
    expect(store.stationCapacity).toBe(dense.stations.length);
    store.dispose();
  });

  it('dispose releases every geometry and material exactly once', () => {
    const store = new RibbonMeshStore();
    store.update(
      buildLiftRibbonData(
        C172S_BASELINE_CONFIG,
        analyze(C172S_BASELINE_CONFIG, C172S_BASELINE_FLIGHT),
        'ratio',
      ),
    );
    const geos = [store.ribbonGeo, store.ridgeGeo, store.stallGeo];
    const mats = [store.ribbonMaterial, store.ridgeMaterial, store.stallMaterial];
    const disposedFlags: boolean[] = [];
    for (const g of geos) {
      g.addEventListener('dispose', () => disposedFlags.push(true));
    }
    for (const m of mats) {
      m.addEventListener('dispose', () => disposedFlags.push(true));
    }

    store.dispose();
    store.dispose(); // idempotent: no double release
    expect(disposedFlags).toHaveLength(6);
    expect(store.counters.disposals).toBe(1);
  });
});
