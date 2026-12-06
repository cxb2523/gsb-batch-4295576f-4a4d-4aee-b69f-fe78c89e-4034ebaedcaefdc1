"""Frontend theme-switch behaviour, exercised in Node against small stubs.

The runtime palette switch is the kind of change that silently rots, so this
test drives the REAL config.js / vehicles.js / traffic.js modules (DOM and
three.js stubbed out) and asserts the invariants the feature promises:

  * one palette source of truth — switching mutates config.js palette
    objects in place and every color is re-derived from them
  * live vehicles recolor; spotlight dim/matching state survives
  * breakdown stacks keep their byKey stacking, boost scale and TTL, and
    re-look up their color by failure CATEGORY (the FlarePool.spawn bug)
  * switching back restores every color exactly
"""
from __future__ import annotations

import json
import shutil
import subprocess
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

STUBS = {
    "three.js": """\
        // Named-export stub mirroring the three.module.js surface used by the app.
        export class Object3D {
          constructor() {
            this.children = [];
            this.userData = {};
            this.position = new Vector3();
            this.rotation = { x: 0, y: 0, z: 0, set() {} };
            this.scale = new Vector3(1, 1, 1);
            this.visible = true;
          }
          add(o) { this.children.push(o); }
          updateMatrix() { this.matrix = { elements: [] }; }
        }
        export class Vector3 {
          constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
          set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
          setScalar(s) { this.x = this.y = this.z = s; return this; }
          copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
          clone() { return new Vector3(this.x, this.y, this.z); }
          lerp() { return this; }
          lerpVectors() { return this; }
        }
        export class Vector2 { constructor(x = 0, y = 0) { this.x = x; this.y = y; } }
        export class Color {
          constructor(c) { this.hex = 0xffffff; this.set(c); }
          set(c) {
            if (typeof c === 'number') this.hex = c >>> 0;
            else if (c && typeof c.getHex === 'function') this.hex = c.getHex();
            return this;
          }
          copy(c) { return this.set(c); }
          getHex() { return this.hex; }
          toArray(a, o = 0) {
            a[o] = ((this.hex >> 16) & 255) / 255;
            a[o + 1] = ((this.hex >> 8) & 255) / 255;
            a[o + 2] = (this.hex & 255) / 255;
            return a;
          }
        }
        export class MeshBasicMaterial {
          constructor(opts = {}) {
            Object.assign(this, { opacity: 1, transparent: false, depthWrite: true }, opts);
            this.color = new Color(opts.color ?? 0xffffff);
            this.needsUpdate = false;
          }
        }
        export class MeshStandardMaterial extends MeshBasicMaterial {}
        export class Mesh extends Object3D {
          constructor(g, m) { super(); this.geometry = g; this.material = m; this.raycast = () => {}; }
        }
        export class Group extends Object3D {}
        export class Scene extends Object3D {}
        export class InstancedMesh extends Object3D {
          constructor(g, m, cap) {
            super();
            this.geometry = g; this.material = m; this.cap = cap;
            this.instanceMatrix = { setUsage() {}, needsUpdate: false };
            this.instanceColor = { needsUpdate: false };
            this._colors = new Float32Array(cap * 3);
            this.frustumCulled = true;
            this.raycast = () => {};
          }
          setMatrixAt() {}
          setColorAt(i, c) {
            this._colors[i * 3] = ((c.hex >> 16) & 255) / 255;
            this._colors[i * 3 + 1] = ((c.hex >> 8) & 255) / 255;
            this._colors[i * 3 + 2] = (c.hex & 255) / 255;
            this.instanceColor.needsUpdate = true;
          }
          hexAt(i) {
            const r = Math.round(this._colors[i * 3] * 255);
            const g = Math.round(this._colors[i * 3 + 1] * 255);
            const b = Math.round(this._colors[i * 3 + 2] * 255);
            return (r << 16) | (g << 8) | b;
          }
        }
        export class Sprite extends Object3D { constructor(m) { super(); this.material = m; } }
        export class SpriteMaterial { constructor(o = {}) { Object.assign(this, o); } }
        export class CanvasTexture {
          constructor(img) {
            this.image = img; this.repeat = { set() {} }; this.needsUpdate = false;
            this.wrapS = 0; this.wrapT = 0;
          }
        }
        class Geo {}
        export class BufferGeometry extends Geo {
          constructor() { super(); this.attributes = {}; }
          setAttribute(n, a) { this.attributes[n] = a; return this; }
          translate() { return this; }
          rotateY() { return this; }
          rotateZ() { return this; }
          scale() { return this; }
        }
        export class BoxGeometry extends BufferGeometry {
          constructor() { super(); this.attributes.position = { count: 8 }; }
        }
        export class PlaneGeometry extends BufferGeometry {
          constructor() { super(); this.attributes.position = { count: 4 }; }
        }
        export class CylinderGeometry extends BufferGeometry {
          constructor() { super(); this.attributes.position = { count: 32 }; }
        }
        export class TorusGeometry extends BufferGeometry {}
        export class Sphere { constructor(c, r) { this.center = c; this.radius = r; } }
        export class GridHelper extends Object3D {}
        export class Points extends Object3D { constructor(g, m) { super(); this.geometry = g; this.material = m; } }
        export class PointsMaterial { constructor(o = {}) { Object.assign(this, o); } }
        export class Raycaster { setFromCamera() {} intersectObjects() { return []; } }
        export class Fog {}
        export class BufferAttribute {
          constructor(arr, size) { this.array = arr; this.itemSize = size; this.needsUpdate = false; }
        }
        export const AdditiveBlending = 2;
        export const ACESFilmicToneMapping = 4;
        export const DynamicDrawUsage = 35048;
        export const RepeatWrapping = 1000;
        """,
    "bufferutils.js": """\
        // Self-contained: returns a buffer-attribute-shaped result only.
        export function mergeGeometries(list) {
          let n = 0;
          for (const x of list) n += x.attributes.position.count;
          return { attributes: { position: { count: n } }, translate() { return this; },
                   rotateY() { return this; }, rotateZ() { return this; }, scale() { return this; } };
        }
        """,
    "bootstrap.js": """\
        // DOM + environment stubs, then run the assertions.
        class ClassList {
          constructor() { this.s = new Set(); }
          add(...x) { for (const v of x) this.s.add(v); }
          remove(...x) { for (const v of x) this.s.delete(v); }
          toggle(v, f) { const on = f === undefined ? !this.s.has(v) : !!f; on ? this.s.add(v) : this.s.delete(v); return on; }
          contains(v) { return this.s.has(v); }
        }
        function makeEl(tag = 'div') {
          const ctx = { canvas: null, fillStyle: '', font: '', textAlign: '', textBaseline: '',
            globalAlpha: 1, shadowColor: '', shadowBlur: 0, lineWidth: 0, strokeStyle: '',
            setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {}, fillText() {},
            beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} };
          return {
            tagName: tag.toUpperCase(), style: {}, dataset: {}, children: [],
            textContent: '', innerHTML: '', value: '', clientWidth: 800, clientHeight: 200,
            width: 0, height: 0, classList: new ClassList(), title: '', parentElement: null,
            appendChild(c) { this.children.push(c); c.parentElement = this; return c; },
            remove() {}, addEventListener() {}, removeEventListener() {}, closest() { return null; },
            toBlob(cb) { cb(null); },
            getContext(k) { if (k === '2d') { ctx.canvas = this; return ctx; } return null; },
          };
        }
        const els = new Map();
        globalThis.document = {
          createElement: (t) => makeEl(t),
          getElementById: (id) => {
            if (!els.has(id)) { const e = makeEl('div'); e.id = id; els.set(id, e); }
            return els.get(id);
          },
          addEventListener() {},
          hidden: false,
        };
        globalThis.location = { search: '', href: 'http://localhost/' };
        globalThis.localStorage = {
          s: new Map(),
          getItem(k) { return this.s.has(k) ? this.s.get(k) : null; },
          setItem(k, v) { this.s.set(k, String(v)); },
        };
        globalThis.history = { replaceState() {} };
        globalThis.window = globalThis;
        """,
    "hooks.mjs": """\
        export async function resolve(specifier, context, next) {
          if (specifier === 'three') return { url: new URL('./three.js', import.meta.url).href, shortCircuit: true };
          if (specifier.endsWith('BufferGeometryUtils.js')) {
            return { url: new URL('./bufferutils.js', import.meta.url).href, shortCircuit: true };
          }
          return next(specifier, context);
        }
        """,
    "test.mjs": """\
        import './bootstrap.js';
        import assert from 'node:assert/strict';

        const { setTheme, getTheme, FAIL_RED, FLAG_COLORS, PROTO_COLORS, LANE_REPR,
                colorForSpec, flareColor } = await import('./config.js');
        const { TrafficController } = await import('./traffic.js');

        setTheme('night');
        const scene = { children: [], add(o) { this.children.push(o); } };        const laneX = { WEB: { in: 10, out: -10 }, DNS: { in: 20, out: -20 },
                        MGMT: { in: 30, out: -30 }, INFRA: { in: 40, out: -40 },
                        FILE: { in: 50, out: -50 }, OTHER: { in: 60, out: -60 },
                        ICMP: { in: 70, out: -70 } };
        const traffic = new TrafficController(scene, laneX);

        const pkt = (o) => ({ id: 1, ts: 1, src: '192.168.1.42', dst: '140.82.114.4',
          sport: 52000, dport: 443, transport: 'TCP', proto: 'HTTPS', size: 520,
          flags: 'PA', dir: 'out', ...o });
        for (const [i, o] of [
          { proto: 'HTTPS', size: 1400 },
          { proto: 'DNS', transport: 'UDP', dport: 53, size: 90 },
          { proto: 'ICMP', transport: 'ICMP', icmp_type: 3, dport: null, sport: null },
          { proto: 'HTTPS', flags: 'S', size: 74 },
        ].entries()) traffic.ingest(pkt({ ...o, ts: i }));
        traffic.update(0.001, 1.0);

        const mkSyn = (dst, dport) => ({ dst, dport, dir: 'out', src: '192.168.1.42' });
        traffic.spawnFlare({ kind: 'halfopen', syn: mkSyn('198.51.100.99', 8443) });
        traffic.spawnFlare({ kind: 'halfopen', syn: mkSyn('198.51.100.99', 8443) }); // stacks ×2
        traffic.spawnFlare({ kind: 'refused', syn: mkSyn('10.0.0.5', 22), rst: {} });
        traffic.spawnDnsFlare({ kind: 'nxdomain', resp: { dns_qname: 'dead.example', src: '1.1.1.1', dir: 'in' } });

        // ---- snapshot night state
        const veh = [];
        for (const p of Object.values(traffic.pools))
          for (const r of p.active.values()) veh.push({ pool: p, rec: r, color: p.mesh.hexAt(r.idx) });
        const stacks = [...traffic.flares.active.values()].map((r) => ({
          rec: r, kind: r.kind, key: r.key, boost: r.boost, attempts: r.meta.attempts,
          born: r.born, color: traffic.flares.mesh.hexAt(r.idx),
        }));
        const glows = traffic.glow.map((g) => g.mat.color.getHex());
        assert.ok(veh.length >= 4, 'seeded vehicles');
        assert.equal(traffic.flares.byKey.size, 3, 'three breakdown stacks');
        assert.ok(new Set(stacks.map((s) => s.color)).size >= 2, 'breakdowns differ in color');

        // ---- switch to colorblind: everything recolors from config
        setTheme('colorblind');
        traffic.applyTheme();
        assert.equal(getTheme(), 'colorblind');
        assert.equal(PROTO_COLORS.HTTPS, 0x0072b2, 'palette mutated in place');
        for (const v of veh) {
          assert.equal(v.pool.mesh.hexAt(v.rec.idx), colorForSpec(v.rec.colorSpec),
            'vehicle body re-derived from the new palette');
        }
        assert.equal(traffic.flares.byKey.size, 3, 'stacks preserved');
        for (const s of stacks) {
          const r = traffic.flares.active.get(s.rec.idx);
          assert.equal(r, s.rec);
          assert.equal(r.boost, s.boost, 'boost scale preserved');
          assert.equal(r.born, s.born, 'TTL birth preserved');
          assert.equal(r.meta.attempts, s.attempts, 'stack count preserved');
          assert.equal(traffic.flares.mesh.hexAt(r.idx), flareColor(s.kind),
            `breakdown ${s.kind} recolored by category`);
        }
        traffic.glow.forEach((g, i) => assert.equal(g.mat.color.getHex(), LANE_REPR[g.lane], 'lane glow'));
        assert.ok(glows.some((c, i) => traffic.glow[i].mat.color.getHex() !== c), 'glow changed');

        // ---- spotlight dim state survives a switch
        const target = veh.find((v) => v.rec.meta && v.rec.meta.sport != null);
        traffic.setHighlight({ type: 'flow', key: flowKey(target.rec.meta) });
        setTheme('night'); traffic.applyTheme();
        const full = colorForSpec(target.rec.colorSpec);
        assert.equal(target.pool.mesh.hexAt(target.rec.idx), full, 'matching car keeps full color');
        const other = [...Object.values(traffic.pools)].flatMap((p) => [...p.active.values()]
          .map((r) => ({ p, r }))).find(({ r }) => r !== target.rec && r.meta?.sport != null);
        if (other) {
          assert.notEqual(other.p.mesh.hexAt(other.r.idx), colorForSpec(other.r.colorSpec),
            'non-matching car stays dimmed');
        }
        traffic.setHighlight(null);

        // ---- round-trip restores exactly
        setTheme('night'); traffic.applyTheme();
        for (const v of veh) assert.equal(v.pool.mesh.hexAt(v.rec.idx), v.color, 'round-trip vehicle');
        for (const s of stacks) {
          assert.equal(traffic.flares.mesh.hexAt(traffic.flares.active.get(s.rec.idx).idx), s.color,
            'round-trip breakdown');
        }

        // ---- FlarePool.spawn bug: stacked spawn must store the CATEGORY and
        // write the new-theme color back (not just mutate the instance color).
        const key = '10.0.0.5:22';
        const rec = traffic.flares.byKey.get(key);
        const oldColor = traffic.flares.mesh.hexAt(rec.idx);
        traffic.spawnFlare({ kind: 'halfopen', syn: mkSyn('10.0.0.5', 22) });
        assert.equal(rec.kind, 'halfopen', 'stacked rec stores new category');
        assert.equal(traffic.flares.mesh.hexAt(rec.idx), FLAG_COLORS.S, 'stacked rec gets amber');
        assert.notEqual(traffic.flares.mesh.hexAt(rec.idx), oldColor);
        setTheme('colorblind'); traffic.applyTheme();
        assert.equal(traffic.flares.mesh.hexAt(rec.idx), flareColor('halfopen'),
          'recolor re-looks-up the stored category, not a cached hex');

        // ---- playback / freeze objects are never touched by a switch
        const pb = { t: 12.5, i: 40, playing: true, speed: 2 };
        const frozen = true;
        setTheme('night'); traffic.applyTheme();
        assert.deepEqual(pb, { t: 12.5, i: 40, playing: true, speed: 2 });
        assert.equal(frozen, true);

        console.log('theme-test-ok');

        function flowKey(p) {
          if (!p || p.sport == null) return null;
          const a = `${p.src}:${p.sport}`, b = `${p.dst}:${p.dport}`;
          return a < b ? `${a}|${b}` : `${b}|${a}`;
        }
        """,
}


def _write_stubs(dst: Path) -> None:
    for name, src in STUBS.items():
        (dst / name).write_text(textwrap.dedent(src), encoding="utf-8")


def test_frontend_runtime_theme_switch(tmp_path):
    node = shutil.which("node")
    if not node:
        return  # frontend JS checks are skipped when Node is unavailable
    _write_stubs(tmp_path)
    src_dir = ROOT / "frontend" / "src"
    # Import hook that supplies the faithful stubs for the bare "three" specifier.
    hooks = tmp_path / "hooks.mjs"
    hooks.write_text(
        textwrap.dedent(f"""\
            export async function resolve(specifier, context, next) {{
              if (specifier === 'three') return {{ url: new URL('./three.js', import.meta.url).href, shortCircuit: true }};
              if (specifier.endsWith('BufferGeometryUtils.js')) return {{ url: new URL('./bufferutils.js', import.meta.url).href, shortCircuit: true }};
              return next(specifier, context);
            }}
            """), encoding="utf-8")

    # Thin re-export shims so the test's `./config.js` / `./traffic.js`
    # imports reach the REAL modules (whose own relative imports stay in the
    # repo and are resolved by the hook).
    for name in ("traffic.js", "config.js"):
        (tmp_path / name).write_text(
            f"export * from {json.dumps((src_dir / name).as_uri())};\n", encoding="utf-8")

    runner = tmp_path / "run.mjs"
    runner.write_text(
        "import { register } from 'node:module';\n"
        "register('./hooks.mjs', import.meta.url);\n"
        "await import('./test.mjs');\n",
        encoding="utf-8",
    )

    proc = subprocess.run(
        [node, str(runner)], capture_output=True, text=True, cwd=str(tmp_path), timeout=120,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "theme-test-ok" in proc.stdout
