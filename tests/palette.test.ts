import { describe, expect, it, vi } from 'vitest';
import type { Tracked } from '#lib/fleet.js';
import { layouts } from '#lib/layout.js';
import {
  paintLabels,
  paintTrains,
  type Focus,
  type Label,
  type Palette
} from '#lib/map/painter.js';
import {
  buildPalette,
  edge,
  forgetPalettes,
  paletteFor,
  tint,
  type Scheme
} from '#lib/map/palette.js';

describe('tint', () => {
  it('darkens a light line', () => {
    expect(tint('rgb(255, 211, 0)')).toBe('rgb(140, 116, 0)');
  });

  it('lightens a dark line', () => {
    expect(tint('rgb(0, 0, 0)')).toBe('rgb(115, 115, 115)');
  });
});

describe('edge', () => {
  it('darkens a line by day and lightens it by night', () => {
    expect(edge('rgb(227, 32, 23)', false)).toBe('rgb(102, 14, 10)');
    expect(edge('rgb(227, 32, 23)', true)).toBe('rgb(242, 155, 151)');
  });
});

// the tokens readPalette asks for, as app.css has them under each scheme
const TOKENS: Record<Scheme, Record<string, string>> = {
  light: {
    '--paper': '#ffffff',
    '--river': '#d4e9f7',
    '--station-ink': '#0019a8',
    '--ring': '#14181f',
    '--ring-fill': '#ffffff',
    '--accent': '#0019a8',
    '--northern': '#000000',
    '--piccadilly': '#003688',
    '--metropolitan': '#9b0056',
    '--elizabeth': '#6950a1',
    '--weaver': '#9b0058'
  },
  dark: {
    '--paper': '#0e131b',
    '--river': '#16304a',
    '--station-ink': '#c3d0ff',
    '--ring': '#e9eef6',
    '--ring-fill': '#0e131b',
    '--accent': '#9db1ff',
    '--northern': '#dfe3e8',
    '--piccadilly': '#5b8def',
    '--metropolitan': '#d0559a',
    '--elizabeth': '#9d86d4',
    '--weaver': '#d0559a'
  }
};

const hex = (value: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};

/** Stands in for the browser: resolves var() tokens and hex colours to rgb() under a scheme */
const resolverFor = (scheme: Scheme) => (colour: string) => {
  const token = colour.match(/^var\((--[\w-]+)\)$/)?.[1];
  const value = token ? TOKENS[scheme][token] : colour;
  if (value === undefined) throw new Error(`no token ${colour}`);
  return value.startsWith('#') ? hex(value) : value;
};

describe('buildPalette', () => {
  const day = buildPalette(resolverFor('light'), false);
  const night = buildPalette(resolverFor('dark'), true);

  it('reads different colours once the scheme flips', () => {
    expect(night.paper).not.toBe(day.paper);
    expect(night.stationInk).not.toBe(day.stationInk);
    expect(night.halo).not.toBe(day.halo);
    expect(night.ring).not.toBe(day.ring);
  });

  it('restrands the night lines but keeps the rest, re-edging them all', () => {
    expect(night.lines.northern).not.toBe(day.lines.northern);
    expect(night.lines.central).toBe(day.lines.central);
    expect(night.edges.central).not.toBe(day.edges.central);
    expect(night.tints.central).toBe(day.tints.central);
  });
});

describe('paletteFor', () => {
  it('builds a scheme’s palette once and then reuses it', () => {
    forgetPalettes();
    const build = vi.fn(() => buildPalette(resolverFor('light'), false));
    const first = paletteFor('light', build);
    expect(paletteFor('light', build)).toBe(first);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('keeps the schemes apart, so switching back hits the cache', () => {
    forgetPalettes();
    const day = paletteFor('light', () => buildPalette(resolverFor('light'), false));
    const night = paletteFor('dark', () => buildPalette(resolverFor('dark'), true));
    expect(night).not.toBe(day);
    expect(night.paper).not.toBe(day.paper);
    expect(paletteFor('light', () => buildPalette(resolverFor('light'), false))).toBe(day);
    expect(paletteFor('dark', () => buildPalette(resolverFor('dark'), true))).toBe(night);
  });

  it('rebuilds once forgotten, rather than handing back stale colours', () => {
    forgetPalettes();
    const before = paletteFor('light', () => buildPalette(resolverFor('light'), false));
    forgetPalettes();
    const after = paletteFor('light', () => buildPalette(resolverFor('light'), false));
    expect(after).not.toBe(before);
    expect(after).toEqual(before);
  });
});

interface Call {
  method: string;
  strokeStyle: string;
  fillStyle: string;
}

/** A 2d context that records the colours every drawing call went out in */
function mockContext() {
  const calls: Call[] = [];
  const ctx: Record<string, unknown> = {
    strokeStyle: '',
    fillStyle: '',
    globalAlpha: 1,
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    font: '',
    textAlign: 'left',
    textBaseline: 'middle'
  };
  const methods = [
    'save',
    'restore',
    'translate',
    'rotate',
    'beginPath',
    'closePath',
    'moveTo',
    'lineTo',
    'quadraticCurveTo',
    'bezierCurveTo',
    'arc',
    'roundRect',
    'fill',
    'stroke',
    'clearRect',
    'fillRect',
    'setLineDash',
    'strokeText',
    'fillText'
  ];
  for (const method of methods) {
    ctx[method] = () =>
      calls.push({
        method,
        strokeStyle: ctx.strokeStyle as string,
        fillStyle: ctx.fillStyle as string
      });
  }
  ctx.measureText = () => ({ width: 40 });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

const label: Label = {
  text: 'Bank',
  x: 10,
  y: 10,
  align: 'left',
  size: 12,
  station: 1,
  box: { x: 0, y: 0, w: 10, h: 10 }
};

const train: Tracked = {
  key: 'train-1',
  reading: { id: '1', line: 'central', to: 'Epping', dest: null, where: '', from: null, stops: [] },
  legs: [],
  shown: { x: 0, y: 0, ox: 0, oy: 0, angle: 0, at: null, between: [0, 1], f: 0, speed: 0 },
  opacity: 1,
  gone: false
};

const focus: Focus = {
  shown: new Set(['central']),
  lines: null,
  previous: null,
  fade: 1,
  station: null,
  train: 'train-1'
};

describe('theme repaint', () => {
  it('draws label halos, train outlines and the selection ring from the one palette', () => {
    const palette: Palette = buildPalette(resolverFor('dark'), true);
    const { ctx, calls } = mockContext();

    paintLabels(ctx, palette, [label]);
    paintTrains(
      ctx,
      { k: 1, x: 400, y: 300, width: 800, height: 600 },
      layouts.geographic,
      palette,
      focus,
      [train],
      0,
      null
    );

    // the station name's halo and ink are the palette's own
    expect(calls.find((call) => call.method === 'strokeText')?.strokeStyle).toBe(palette.paper);
    expect(calls.find((call) => call.method === 'fillText')?.fillStyle).toBe(palette.stationInk);

    // the selected train's pulsing ring is the palette's halo
    const strokes = calls.filter((call) => call.method === 'stroke');
    expect(strokes.some((call) => call.strokeStyle === palette.halo)).toBe(true);

    // its outline and chevron come from the same palette's edges and tints
    const body = calls.slice(calls.findIndex((call) => call.method === 'roundRect'));
    expect(body.find((call) => call.method === 'fill')?.fillStyle).toBe(palette.lines.central);
    expect(body.find((call) => call.method === 'stroke')?.strokeStyle).toBe(palette.edges.central);
    expect(strokes.at(-1)?.strokeStyle).toBe(palette.tints.central);

    // and nothing went out in a colour from anywhere else
    const colours = new Set([
      palette.paper,
      palette.river,
      palette.stationInk,
      palette.ring,
      palette.ringFill,
      palette.halo,
      ...Object.values(palette.lines),
      ...Object.values(palette.tints),
      ...Object.values(palette.edges)
    ]);
    for (const call of calls) {
      if (call.method === 'stroke' || call.method === 'strokeText') {
        expect(colours.has(call.strokeStyle)).toBe(true);
      }
      if (call.method === 'fill' || call.method === 'fillText') {
        expect(colours.has(call.fillStyle)).toBe(true);
      }
    }
  });
});
