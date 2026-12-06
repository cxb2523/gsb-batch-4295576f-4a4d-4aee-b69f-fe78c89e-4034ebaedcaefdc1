// The thermal filter's frame timeline: warmth, flare and the readouts advance together each
// frame, the readouts refresh a few times a second from one moment's numbers, and a change of
// size lets the old buffers and lettering go and makes them again at the size the frame draws.
import { beforeAll, expect, test } from 'vitest';
import { Vector2 } from 'three/webgpu';
import { uniform, uv, vec3, vec4 } from 'three/tsl';

// The lettering is drawn on a canvas; a bare stub is enough to make and size it.
beforeAll(() => {
  globalThis.document ??= {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ fillStyle: '#000', clearRect() {}, fillRect() {} }),
    }),
  };
});

const thermal = (await import('../src/looks/filter/thermal.js')).default;

// A filter built over a screen of `width` by `height`, with a plain picture behind it.
function build(width = 640, height = 360) {
  const resolution = uniform(new Vector2(width, height));
  const context = {
    colour: { sample: () => vec4(0, 0, 0, 1), rgb: vec4(0, 0, 0, 1), isRTTNode: false },
    uv: uv(),
    resolution,
    pixelRatio: uniform(1),
    background: vec3(0, 0, 0),
    stops: [vec3(1, 1, 1), vec3(1, 1, 1), vec3(1, 1, 1)],
    time: uniform(0),
    ground: () => vec3(0, 0, 0),
  };
  return { made: thermal.build(context), resolution };
}

// Fake signals, each a `{ value }` like the shared uniforms, and the still switch beside them.
function signals({ level = 0, energy = 0, beat = 0 } = {}) {
  return { level: { value: level }, energy: { value: energy }, beat: { value: beat } };
}

const tick = (made, shared, dt = 0.3) => made.frame({ dt, shared, seconds: dt });

test('the readouts come from the same frame as the heat they were drawn with', () => {
  const { made } = build();
  const shared = { signals: signals({ level: 0.6, energy: 0.4 }), still: { value: 0 } };
  tick(made, shared);
  const read = made.readout();
  // What stands on the corners, from the one reading: the spot on the crosshair, then the
  // scale's top and bottom limits.
  expect(read.corner).toEqual([`${read.spot.toFixed(1)}°`, `${read.top.toFixed(1)}°`, `${read.bottom.toFixed(1)}°`]);
  const [spot, top, bottom] = read.corner.map((text) => parseFloat(text));
  expect(spot).toBeCloseTo(read.spot, 1);
  expect(top).toBeCloseTo(read.top, 1);
  expect(bottom).toBeCloseTo(read.bottom, 1);
  // The spot, its limits and the warmth the heat is drawn with are the frame's own numbers.
  expect(read.level).toBeCloseTo(made.warmth.value);
  expect(read.flare).toBeCloseTo(made.flare.value);
  expect(read.energy).toBeCloseTo(0.4);
  expect(read.top).toBeCloseTo(33 + 9 * Math.max(read.energy, read.level));
  expect(read.bottom).toBeCloseTo(17.5 + 2 * read.level);
  // The spot follows the same frame's warmth (and flare) towards its target.
  const target = 24 + 14 * read.level + 4 * read.flare;
  expect(read.spot).toBeGreaterThan(24);
  expect(Math.abs(read.spot - (0.5 * target + 0.5 * 24))).toBeLessThan(0.2);
});

test('the readouts refresh about four times a second, not every frame', () => {
  const { made } = build();
  const shared = { signals: signals({ level: 0.5, energy: 0.3 }), still: { value: 0 } };
  tick(made, shared, 0.1);
  const first = made.readout();
  expect(first).not.toBeNull();
  // Under a quarter second nothing changes.
  tick(made, shared, 0.1);
  expect(made.readout()).toBe(first);
  tick(made, shared, 0.1);
  expect(made.readout()).toBe(first);
  // A quarter second on, the corners are written afresh.
  tick(made, shared, 0.1);
  expect(made.readout()).not.toBe(first);
});

test('a change of size frees the old buffers and lettering and makes them again', () => {
  const { made, resolution } = build(640, 360);
  const shared = { signals: signals({ level: 0.5 }), still: { value: 0 } };
  tick(made, shared);
  const firstSheet = made.osd.sheet;
  const freed = [];
  for (const texture of [firstSheet]) texture.addEventListener('dispose', () => freed.push(texture));

  resolution.value.set(800, 450);
  tick(made, shared);
  expect(freed).toContain(firstSheet);
  expect(made.marks.renderTarget.width).toBe(400);
  expect(made.marks.renderTarget.height).toBe(225);
  expect(made.halo._horizontalRT.width).toBe(200);
  expect(made.halo._horizontalRT.height).toBe(113);

  const secondSheet = made.osd.sheet;
  expect(secondSheet).not.toBe(firstSheet);
  freed.length = 0;
  secondSheet.addEventListener('dispose', () => freed.push(secondSheet));
  resolution.value.set(1024, 576);
  tick(made, shared);
  expect(freed).toContain(secondSheet);
  expect(made.marks.renderTarget.width).toBe(512);
  expect(made.marks.renderTarget.height).toBe(288);
  expect(made.halo._horizontalRT.width).toBe(256);
  expect(made.halo._horizontalRT.height).toBe(144);
});

test('the first frame after a change of size starts the readouts over', () => {
  const { made, resolution } = build(640, 360);
  const shared = { signals: signals({ level: 0.5 }), still: { value: 0 } };
  tick(made, shared);
  const before = made.readout();
  resolution.value.set(800, 450);
  tick(made, shared, 0.02);
  // Even under the quarter second, the new screen writes the corners at once, and the spot
  // starts again from the signal rather than carrying the old one.
  const after = made.readout();
  expect(after).not.toBe(before);
  // The spot starts again from 24 and takes half of this frame's gap, rather than the many
  // steps it had taken on the screen before (give or take the reading's own jitter).
  const expected = 24 + 0.5 * (24 + 14 * after.level + 4 * after.flare - 24);
  expect(Math.abs(after.spot - expected)).toBeLessThan(0.2);
});

test('with still on the flare never holds, but the readouts still move', () => {
  const { made } = build();
  const shared = { signals: signals({ level: 0.4, energy: 0.2, beat: 0.9 }), still: { value: 1 } };
  tick(made, shared);
  expect(made.flare.value).toBe(0);
  const first = made.readout();
  // A beat would flare the hottest parts; with still asked for it does not.
  shared.signals.beat.value = 1;
  tick(made, shared);
  expect(made.flare.value).toBe(0);
  // The warmth and the corners carry on regardless: over a few frames the warmth climbs
  // towards the louder level, and the corners follow it.
  const before = made.warmth.value;
  shared.signals.level.value = 0.7;
  for (let i = 0; i < 6; i++) tick(made, shared);
  expect(made.warmth.value).toBeGreaterThan(before);
  const later = made.readout();
  expect(later.level).toBeCloseTo(made.warmth.value);
  expect(later).not.toBe(first);
  expect(made.flare.value).toBe(0);
});
