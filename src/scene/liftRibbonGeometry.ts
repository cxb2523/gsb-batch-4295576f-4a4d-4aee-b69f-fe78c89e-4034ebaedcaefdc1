/**
 * Spanwise Lift Ribbon geometry — framework-agnostic core.
 *
 * The ribbon is rebuilt from the *current* AircraftConfig + VLM output on every
 * parameter change: span stations, local chord, trailing-edge position, and
 * dihedral height all derive from the same wing math used to build the wing
 * loft (`wingDerived` + the NACA 4-digit evaluator), so the ribbon can never
 * retain a previous geometry.
 *
 * Two color scales are supported:
 *  - 'ratio'    : section c_l / cl_max_section; sections at or above 1.0 jump
 *                 to an unmistakable stall red that is outside the ramp colors.
 *  - 'absolute' : raw section c_l on a fixed [0, ABSOLUTE_CL_SCALE_MAX] ramp
 *                 with its own palette; over-limit sections still flash the
 *                 same stall red in both modes.
 *
 * Coordinate frame: +X = aft, +Y = starboard, +Z = up (matches the wing loft).
 */

import * as THREE from 'three';
import { wingDerived } from '../physics/empirical.ts';
import type { AircraftConfig, SolverOutput } from '../physics/types.ts';
import { evalNaca4AtXi, parseNaca4Code } from './naca.ts';

export type RibbonColorMode = 'ratio' | 'absolute';

/** Fixed upper end of the absolute c_l color ramp (section c_l is ~0..2). */
export const ABSOLUTE_CL_SCALE_MAX = 2.0;

/** Chordwise station of the ribbon base: just ahead of the physical trailing edge. */
const BASE_XI = 0.985;
/** Ribbon height per unit section lift coefficient [m per c_l]. */
const HEIGHT_PER_CL = 0.95;
/** Dimmer applied to the lower ribbon edge so the bright ridge reads clearly. */
const BASE_TINT = 0.75;

/** Saturated stall red — deliberately distinct from every ramp stop below. */
export const STALL_COLOR: Readonly<[number, number, number]> = [0.95, 0.16, 0.18];

/**
 * Ratio-scale ramp stops (t in [0, 1] = c_l / cl_max_section, only used while
 * the section is below the limit). Cyan -> emerald -> amber, then a *discrete*
 * jump to stall red at t >= 1 (see ribbonColor).
 */
const RATIO_STOPS: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }> = [
  { at: 0.0, rgb: [0.13, 0.83, 0.93] },
  { at: 0.4, rgb: [0.08, 0.78, 0.52] },
  { at: 0.72, rgb: [0.96, 0.62, 0.08] },
  // End on dark amber so the discrete jump to stall red at t >= 1 is unmistakable.
  { at: 0.9999, rgb: [0.85, 0.42, 0.1] },
];

/**
 * Absolute-scale ramp stops (t in [0, 1] = c_l / ABSOLUTE_CL_SCALE_MAX).
 * Distinct indigo -> cyan -> gold palette so the active scale is obvious,
 * while stall red remains reserved for over-limit sections.
 */
const ABSOLUTE_STOPS: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }> = [
  { at: 0.0, rgb: [0.16, 0.21, 0.62] },
  { at: 0.35, rgb: [0.1, 0.55, 0.92] },
  { at: 0.7, rgb: [0.16, 0.82, 0.86] },
  { at: 1.0, rgb: [0.98, 0.78, 0.2] },
];

function rampColor(
  t: number,
  stops: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }>,
  target: [number, number, number],
): void {
  const x = Math.min(1, Math.max(0, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (x <= b.at) {
      const span = Math.max(1e-9, b.at - a.at);
      const k = (x - a.at) / span;
      target[0] = a.rgb[0] + (b.rgb[0] - a.rgb[0]) * k;
      target[1] = a.rgb[1] + (b.rgb[1] - a.rgb[1]) * k;
      target[2] = a.rgb[2] + (b.rgb[2] - a.rgb[2]) * k;
      return;
    }
  }
  const last = stops[stops.length - 1].rgb;
  target[0] = last[0];
  target[1] = last[1];
  target[2] = last[2];
}

/**
 * Map one section lift coefficient to an RGB ribbon color.
 * Over-limit sections (cl >= clMax) always return the discrete stall red,
 * regardless of the selected color mode, so local exceedance can never hide
 * inside a smooth gradient.
 */
export function ribbonColor(
  cl: number,
  clMax: number,
  mode: RibbonColorMode,
  target: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const limit = Math.max(0.1, clMax);
  if (cl >= limit) {
    target[0] = STALL_COLOR[0];
    target[1] = STALL_COLOR[1];
    target[2] = STALL_COLOR[2];
    return target;
  }
  if (mode === 'absolute') {
    rampColor(cl / ABSOLUTE_CL_SCALE_MAX, ABSOLUTE_STOPS, target);
  } else {
    rampColor(cl / limit, RATIO_STOPS, target);
  }
  return target;
}

/** CSS linear-gradient string for the DOM legend (same stops as ribbonColor). */
export function ribbonLegendGradient(mode: RibbonColorMode): string {
  const stops = mode === 'absolute' ? ABSOLUTE_STOPS : RATIO_STOPS;
  const parts = stops.map((s) => {
    const r = Math.round(s.rgb[0] * 255);
    const g = Math.round(s.rgb[1] * 255);
    const b = Math.round(s.rgb[2] * 255);
    return `rgb(${r}, ${g}, ${b}) ${Math.round(s.at * 100)}%`;
  });
  return `linear-gradient(to right, ${parts.join(', ')})`;
}

export interface RibbonStation {
  /** Spanwise coordinate [m], full span (-b/2 .. +b/2). */
  y: number;
  /** Nondimensional half-span station eta = |y| / (b/2) in [0, 1]. */
  eta: number;
  /** Local chord [m]. */
  chord: number;
  /** Leading-edge X at this station [m]. */
  xLe: number;
  /** Local section lift coefficient c_l(y). */
  cl: number;
  /** True when the section is at/above cl_max_section. */
  stalled: boolean;
}

export interface RibbonData {
  stations: RibbonStation[];
  /** Interleaved xyz base (upper trailing-edge skin) vertices. */
  positions: Float32Array;
  /** Interleaved rgb, two vertices (dimmer base, bright ridge) per station. */
  colors: Float32Array;
  /** Interleaved bright-edge rgb, one vertex per station (for the ridge line). */
  ridgeColors: Float32Array;
  /** Triangle indices for the ribbon band. */
  indices: number[];
  /** Interleaved xyz ridge polyline (top edge). */
  ridgePoints: Float32Array;
  /** Pairs of xyz ridge vertices spanning stalled stations only. */
  stallSegments: Float32Array;
  /** True when at least one station is over-limit. */
  hasStall: boolean;
  /** Deterministic fingerprint of geometry + color inputs. */
  signature: string;
}

/**
 * Build the full ribbon data snapshot from the current config and solver output.
 * Geometry (y, chord, trailing edge x, dihedral z) is recomputed from config,
 * colors from output + selected mode, in one atomic object so a consumer can
 * never pair old geometry with a new color scale.
 */
export function buildLiftRibbonData(
  config: AircraftConfig,
  output: SolverOutput,
  mode: RibbonColorMode,
): RibbonData {
  const wd = wingDerived(config);
  const halfSpan = config.span_m * 0.5;
  const clMax = Math.max(0.1, config.cl_max_section);
  const { m, p, t } = parseNaca4Code(config.naca_code, config.thickness_ratio);
  const teSkin = evalNaca4AtXi(BASE_XI, m, p, t);

  const ys = output.spanwise_y_m;
  const cls = output.spanwise_cl;
  const chords = output.spanwise_chord_m;

  const stations: RibbonStation[] = [];
  // Left tip cap (zero lift) -> VLM strips left-to-right -> right tip cap.
  stations.push(makeTipStation(-halfSpan, wd, clMax));
  for (let i = 0; i < ys.length; i++) {
    const y = ys[i];
    const eta = Math.min(1, Math.abs(y) / Math.max(halfSpan, 1e-6));
    const chord = chords[i];
    stations.push({
      y,
      eta,
      chord,
      xLe: config.x_le_root_m + eta * (wd.x_le_tip - config.x_le_root_m),
      cl: cls[i],
      stalled: cls[i] >= clMax,
    });
  }
  stations.push(makeTipStation(halfSpan, wd, clMax));

  const n = stations.length;
  const positions = new Float32Array(n * 2 * 3);
  const colors = new Float32Array(n * 2 * 3);
  const ridgeColors = new Float32Array(n * 3);
  const ridgePoints = new Float32Array(n * 3);
  const indices: number[] = [];
  const stallPts: number[] = [];
  let hasStall = false;

  const rgb: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < n; i++) {
    const st = stations[i];
    const zDih = st.eta * wd.z_tip;
    const xBase = st.xLe + teSkin.upper.x * st.chord;
    const zBase = zDih + teSkin.upper.z * st.chord;
    const zTop = zBase + st.cl * HEIGHT_PER_CL;

    ribbonColor(st.cl, clMax, mode, rgb);
    if (st.stalled) hasStall = true;

    const vBase = i * 6;
    positions[vBase] = xBase;
    positions[vBase + 1] = st.y;
    positions[vBase + 2] = zBase;
    positions[vBase + 3] = xBase;
    positions[vBase + 4] = st.y;
    positions[vBase + 5] = zTop;

    colors[vBase] = rgb[0] * BASE_TINT;
    colors[vBase + 1] = rgb[1] * BASE_TINT;
    colors[vBase + 2] = rgb[2] * BASE_TINT;
    colors[vBase + 3] = rgb[0];
    colors[vBase + 4] = rgb[1];
    colors[vBase + 5] = rgb[2];

    const rBase = i * 3;
    ridgeColors[rBase] = rgb[0];
    ridgeColors[rBase + 1] = rgb[1];
    ridgeColors[rBase + 2] = rgb[2];

    ridgePoints[rBase] = xBase;
    ridgePoints[rBase + 1] = st.y;
    ridgePoints[rBase + 2] = zTop;
  }

  for (let i = 0; i < n - 1; i++) {
    const b0 = i * 2;
    const t0 = i * 2 + 1;
    const b1 = (i + 1) * 2;
    const t1 = (i + 1) * 2 + 1;
    indices.push(b0, b1, t1, b0, t1, t0);

    // Red emphasis segments along the ridge wherever a stalled strip is present.
    if (stations[i].stalled || stations[i + 1].stalled) {
      const a = i * 3;
      const b = (i + 1) * 3;
      stallPts.push(
        ridgePoints[a],
        ridgePoints[a + 1],
        ridgePoints[a + 2],
        ridgePoints[b],
        ridgePoints[b + 1],
        ridgePoints[b + 2],
      );
    }
  }

  return {
    stations,
    positions,
    colors,
    ridgeColors,
    indices,
    ridgePoints,
    stallSegments: new Float32Array(stallPts),
    hasStall,
    signature: buildSignature(config, output, mode),
  };
}

function makeTipStation(
  y: number,
  wd: ReturnType<typeof wingDerived>,
  clMax: number,
): RibbonStation {
  const eta = 1;
  return {
    y,
    eta,
    chord: wd.c_t,
    xLe: wd.x_le_tip,
    cl: 0,
    stalled: 0 >= clMax,
  };
}

/**
 * Fingerprint of every input that can change ribbon geometry or coloring.
 * A React/rapid-update loop compares this to guarantee the displayed ribbon
 * matches the last parameter set — stale snapshots are rejected outright.
 */
export function buildSignature(
  config: AircraftConfig,
  output: SolverOutput,
  mode: RibbonColorMode,
): string {
  return [
    mode,
    config.span_m,
    config.area_m2,
    config.taper_ratio,
    config.sweep_qc_deg,
    config.dihedral_deg,
    config.x_le_root_m,
    config.naca_code,
    config.thickness_ratio,
    config.cl_max_section,
    output.spanwise_y_m.length,
    output.max_section_cl,
    // Round the spanwise arrays so FP noise cannot force needless rebuilds.
    roundArray(output.spanwise_y_m),
    roundArray(output.spanwise_cl),
    roundArray(output.spanwise_chord_m),
  ].join('|');
}

function roundArray(arr: readonly number[]): string {
  let s = '';
  for (let i = 0; i < arr.length; i++) {
    s += (i === 0 ? '' : ',') + Math.round(arr[i] * 1e7).toString(36);
  }
  return s;
}

export interface RibbonMeshStoreCounters {
  /** Total snapshot applications (including skipped no-op calls). */
  updates: number;
  /** Snapshot applications that actually wrote buffers. */
  rebuilds: number;
  /** Times GPU buffers had to grow (each growth disposes the old buffers). */
  capacityGrowths: number;
  /** Disposals of geometry/material resources. */
  disposals: number;
}

/**
 * Owns the ribbon's THREE GPU resources and updates them in place.
 *
 * Buffer geometry is allocated once and rewritten on every update; capacity is
 * only reallocated (with explicit disposal) when the station count grows, so
 * dragging sliders for an extended session cannot grow GPU memory without
 * bound. A single update() call consumes one immutable RibbonData snapshot,
 * making geometry+color application atomic — there is no intermediate frame in
 * which new colors sit on old geometry.
 */
export class RibbonMeshStore {
  readonly ribbonGeo = new THREE.BufferGeometry();
  readonly ridgeGeo = new THREE.BufferGeometry();
  readonly stallGeo = new THREE.BufferGeometry();
  readonly ribbonMaterial = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.44,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  readonly ridgeMaterial = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
  });
  readonly stallMaterial = new THREE.LineBasicMaterial({
    color: new THREE.Color(STALL_COLOR[0], STALL_COLOR[1], STALL_COLOR[2]),
    transparent: true,
    opacity: 0.95,
    depthTest: false,
  });

  /** Renderable objects — attach these directly via R3F <primitive>. */
  readonly ribbonMesh: THREE.Mesh;
  readonly ridgeLine: THREE.Line;
  readonly stallLine: THREE.LineSegments;

  private capacityStations = 0;
  private lastSignature: string | null = null;
  private disposed = false;

  readonly counters: RibbonMeshStoreCounters = {
    updates: 0,
    rebuilds: 0,
    capacityGrowths: 0,
    disposals: 0,
  };

  constructor() {
    this.ribbonMesh = new THREE.Mesh(this.ribbonGeo, this.ribbonMaterial);
    this.ribbonMesh.renderOrder = 12;
    // Buffers are rewritten in place; skip culling so stale bounds can never
    // make the updated ribbon disappear.
    this.ribbonMesh.frustumCulled = false;

    this.ridgeLine = new THREE.Line(this.ridgeGeo, this.ridgeMaterial);
    this.ridgeLine.renderOrder = 13;
    this.ridgeLine.frustumCulled = false;

    this.stallLine = new THREE.LineSegments(this.stallGeo, this.stallMaterial);
    this.stallLine.renderOrder = 14;
    this.stallLine.frustumCulled = false;
  }

  get lastAppliedSignature(): string | null {
    return this.lastSignature;
  }
  get stationCapacity(): number {
    return this.capacityStations;
  }
  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Apply a ribbon snapshot. Returns true when buffers were (re)written,
   * false when the snapshot was stale (identical signature) and skipped.
   */
  update(data: RibbonData): boolean {
    this.counters.updates++;
    if (this.disposed) {
      throw new Error('RibbonMeshStore.update() called after dispose()');
    }
    if (data.signature === this.lastSignature) {
      return false;
    }

    const n = data.stations.length;
    if (n > this.capacityStations) {
      this.growCapacity(n, data.indices);
      this.counters.capacityGrowths++;
    } else if (n < this.capacityStations) {
      // Smaller snapshot: retarget the triangle list so it cannot index the
      // stale tail of the oversized buffers (draw range also clips it).
      this.ribbonGeo.setIndex(Array.from(data.indices));
    }

    this.writeAttribute(this.ribbonGeo, 'position', data.positions, 3);
    this.writeAttribute(this.ribbonGeo, 'color', data.colors, 3);
    this.writeAttribute(this.ridgeGeo, 'position', data.ridgePoints, 3);
    this.writeAttribute(this.ridgeGeo, 'color', data.ridgeColors, 3);
    this.writeAttribute(this.stallGeo, 'position', data.stallSegments, 3);

    // Only the live vertex range is drawn, so leftover capacity stays invisible.
    this.ribbonGeo.setDrawRange(0, n * 2);
    this.ridgeGeo.setDrawRange(0, n);
    this.stallGeo.setDrawRange(0, data.stallSegments.length / 3);

    this.lastSignature = data.signature;
    this.counters.rebuilds++;
    return true;
  }

  private growCapacity(n: number, indices: readonly number[]): void {
    // Dispose previous attributes before replacing the buffers.
    this.disposeAttributes(this.ribbonGeo);
    this.disposeAttributes(this.ridgeGeo);
    this.disposeAttributes(this.stallGeo);

    this.ribbonGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(n * 2 * 3), 3),
    );
    this.ribbonGeo.setAttribute(
      'color',
      new THREE.BufferAttribute(new Float32Array(n * 2 * 3), 3),
    );
    this.ribbonGeo.setIndex(Array.from(indices));

    this.ridgeGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(n * 3), 3),
    );
    this.ridgeGeo.setAttribute(
      'color',
      new THREE.BufferAttribute(new Float32Array(n * 3), 3),
    );
    // Worst case: every inter-station interval is a stall segment (2 verts each).
    const maxStallVerts = Math.max(2, (n - 1) * 2);
    this.stallGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(maxStallVerts * 3), 3),
    );

    this.capacityStations = n;
  }

  private writeAttribute(
    geo: THREE.BufferGeometry,
    name: string,
    src: Float32Array,
    itemSize: number,
  ): void {
    const attr = geo.getAttribute(name) as THREE.BufferAttribute | undefined;
    if (!attr) {
      geo.setAttribute(name, new THREE.BufferAttribute(new Float32Array(src), itemSize));
      return;
    }
    const dst = attr.array as Float32Array;
    dst.set(src);
    attr.needsUpdate = true;
  }

  private disposeAttributes(geo: THREE.BufferGeometry): void {
    for (const name of ['position', 'color']) {
      const attr = geo.getAttribute(name) as THREE.BufferAttribute | undefined;
      if (attr) attr.dispose();
    }
    const index = geo.getIndex();
    if (index) index.dispose();
  }

  /** Release every GPU resource owned by this store. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.ribbonGeo.dispose();
    this.ridgeGeo.dispose();
    this.stallGeo.dispose();
    this.ribbonMaterial.dispose();
    this.ridgeMaterial.dispose();
    this.stallMaterial.dispose();
    this.counters.disposals++;
    this.disposed = true;
  }
}
