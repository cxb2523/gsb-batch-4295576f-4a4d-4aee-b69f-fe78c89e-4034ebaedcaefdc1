'use client';

import { useEffect, useRef } from 'react';

import './Iridescence.css';

const VERTEX = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uResolution;
uniform float uTime;
uniform vec3 uColor;
uniform vec2 uMouse;
uniform float uAmplitude;
uniform float uScale;
uniform float uRotation;
uniform int uDetail;
uniform float uWarp;
uniform float uHue;
uniform float uSaturation;
uniform float uBrightness;
uniform float uContrast;
uniform float uGrain;
uniform float uSeed;
uniform float uFade;
uniform float uOpacity;
uniform sampler2D uField;
uniform float uStir;
uniform vec3 uPointer;
uniform float uSheen;
uniform vec4 uSwirls[6];
in vec2 vUv;
out vec4 outColor;

vec3 hueRotate(vec3 c, float angle) {
  const vec3 k = vec3(0.57735027);
  float ca = cos(angle);
  return c * ca + cross(k, c) * sin(angle) + k * dot(k, c) * (1.0 - ca);
}

float smootherstep(float edge, float x) {
  float t = clamp(x / edge, 0.0, 1.0);
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

float hash(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.x + p.y) * p.x);
}

void main() {
  float mr = min(uResolution.x, uResolution.y);
  vec2 aspect = uResolution / mr;
  vec2 st = vUv - texture(uField, vUv).rg * uStir;

  for (int k = 0; k < 6; k++) {
    vec4 swirl = uSwirls[k];
    if (swirl.w == 0.0) continue;
    vec2 delta = (st - swirl.xy) * aspect;
    float angle = swirl.w * exp(-dot(delta, delta) / (swirl.z * swirl.z));
    float ca = cos(angle);
    float sa = sin(angle);
    st = swirl.xy + vec2(ca * delta.x - sa * delta.y, sa * delta.x + ca * delta.y) / aspect;
  }

  vec2 uv = (st * 2.0 - 1.0) * aspect;
  float c = cos(uRotation);
  float s = sin(uRotation);
  uv = mat2(c, -s, s, c) * uv / uScale;
  uv += (uMouse - vec2(0.5)) * uAmplitude;

  float d = -uTime * 0.5;
  float a = 0.0;
  for (int i = 0; i < 24; i++) {
    if (i >= uDetail) break;
    float fi = float(i);
    a += cos(fi - d - a * uv.x * uWarp);
    d += sin(uv.y * fi + a);
  }
  d += uTime * 0.5;
  vec3 col = vec3(cos(uv * vec2(d, a)) * 0.6 + 0.4, cos(a + d) * 0.5 + 0.5);
  col = cos(col * cos(vec3(d, a, 2.5)) * 0.5 + 0.5) * uColor;

  vec2 toPointer = (vUv - uPointer.xy) * aspect;
  col += col * uPointer.z * uSheen * 0.8 * exp(-dot(toPointer, toPointer) / 0.09);

  col = hueRotate(col, uHue);
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, uSaturation);
  col = (col - 0.5) * uContrast + 0.5;
  col *= uBrightness;
  col += (hash(gl_FragCoord.xy + uSeed) - 0.5) * uGrain * 0.12;
  col = clamp(col, 0.0, 1.0);

  float alpha = uOpacity;
  if (uFade > 0.0) {
    vec2 px = vUv * uResolution;
    float edge = uFade * mr * 0.5;
    alpha *= smootherstep(edge, px.x) * smootherstep(edge, uResolution.x - px.x);
    alpha *= smootherstep(edge, px.y) * smootherstep(edge, uResolution.y - px.y);
  }
  outColor = vec4(col * alpha, alpha);
}`;

const FIELD_COLUMNS = 48;
const MAX_SWIRLS = 6;
const SWIRL_LIFE = 3.2;

const UNIFORM_NAMES = [
  'uResolution',
  'uTime',
  'uColor',
  'uMouse',
  'uAmplitude',
  'uScale',
  'uRotation',
  'uDetail',
  'uWarp',
  'uHue',
  'uSaturation',
  'uBrightness',
  'uContrast',
  'uGrain',
  'uSeed',
  'uFade',
  'uOpacity',
  'uField',
  'uStir',
  'uPointer',
  'uSheen',
  'uSwirls',
];

const CONTEXT_ATTRIBUTES = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const compileShader = (gl, type, source) => {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
};

const normalizeSettings = (input) => ({
  colorKey: Array.isArray(input.color) ? input.color.join(',') : String(input.color),
  color: input.color,
  speed: input.speed,
  amplitude: input.amplitude,
  mouseReact: input.mouseReact,
  scale: Math.max(0.05, input.scale),
  detail: clamp(Math.round(input.detail), 1, 24),
  rotation: input.rotation,
  warp: input.warp,
  hueShift: input.hueShift,
  saturation: Math.max(0, input.saturation),
  brightness: Math.max(0, input.brightness),
  contrast: Math.max(0, input.contrast),
  stir: Math.max(0, input.stir),
  sheen: Math.max(0, input.sheen),
  clickSwirl: input.clickSwirl,
  grain: clamp(input.grain, 0, 1),
  fade: clamp(input.fade, 0, 1),
  opacity: clamp(input.opacity, 0, 1),
  resolution: clamp(input.resolution, 0.1, 2),
  paused: input.paused,
});

/**
 * Owns the WebGL2 context, GPU resources, the animation loop and all DOM
 * listeners for a single canvas. The context is requested exactly once;
 * parameter updates only replace the settings snapshot and wake the loop,
 * while a lost/restored context rebuilds every GPU resource in place.
 */
const createIridescenceController = (canvas, root, initialSettings) => {
  const gl = canvas.getContext('webgl2', CONTEXT_ATTRIBUTES);
  if (!gl) return null;

  let settings = initialSettings;
  let disposed = false;
  let contextLost = false;
  let rafId = 0;
  let lastTime = 0;
  let visible = true;
  let resources = null;

  const probe = document.createElement('canvas');
  probe.width = 1;
  probe.height = 1;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  const reduceMotion =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false;

  const pointer = { x: 0.5, y: 0.5, px: 0, py: 0, inside: false, tracked: false };
  const state = {
    width: 1,
    height: 1,
    phase: 0,
    mouse: [0.5, 0.5],
    presence: 0,
    color: [1, 1, 1],
    colorKey: '',
    cols: 0,
    rows: 0,
    field: new Float32Array(0),
    scratch: new Float32Array(0),
    fieldActive: false,
    swirls: [],
    seed: 0,
  };
  const swirlData = new Float32Array(MAX_SWIRLS * 4);

  const buildResources = () => {
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) {
      if (program) gl.deleteProgram(program);
      if (vertex) gl.deleteShader(vertex);
      if (fragment) gl.deleteShader(fragment);
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      return null;
    }
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const positionLocation = gl.getAttribLocation(program, 'aPosition');
    gl.enableVertexAttribArray(positionLocation);
    gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

    const uniforms = {};
    for (const name of UNIFORM_NAMES) {
      uniforms[name] = gl.getUniformLocation(program, name);
    }

    const fieldTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, fieldTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(uniforms.uField, 0);

    return { vertex, fragment, program, buffer, fieldTexture, uniforms };
  };

  const releaseResources = (bundle) => {
    if (!bundle) return;
    gl.deleteTexture(bundle.fieldTexture);
    gl.deleteBuffer(bundle.buffer);
    gl.deleteProgram(bundle.program);
    gl.deleteShader(bundle.vertex);
    gl.deleteShader(bundle.fragment);
  };

  resources = buildResources();
  if (!resources) return null;

  const resolveColor = (s) => {
    if (s.colorKey === state.colorKey) return;
    state.colorKey = s.colorKey;
    if (Array.isArray(s.color)) {
      state.color = [0, 1, 2].map((i) => clamp(Number(s.color[i] ?? 1), 0, 1));
      return;
    }
    if (!probeCtx) return;
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = '#ffffff';
    probeCtx.fillStyle = String(s.color);
    probeCtx.fillRect(0, 0, 1, 1);
    const [r, g, b] = probeCtx.getImageData(0, 0, 1, 1).data;
    state.color = [r / 255, g / 255, b / 255];
  };

  const layoutField = () => {
    const cols = FIELD_COLUMNS;
    const rows = clamp(Math.round((cols * state.height) / state.width), 6, 96);
    if (cols === state.cols && rows === state.rows) return;
    state.cols = cols;
    state.rows = rows;
    state.field = new Float32Array(cols * rows * 2);
    state.scratch = new Float32Array(cols * rows * 2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resources.fieldTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, cols, rows, 0, gl.RG, gl.FLOAT, state.field);
  };

  const brush = (x, y, dx, dy) => {
    const { cols, rows, field } = state;
    const radius = 0.22;
    const aspect = state.width / state.height;
    const fromCol = Math.max(0, Math.floor((x - radius / aspect) * cols));
    const toCol = Math.min(cols - 1, Math.ceil((x + radius / aspect) * cols));
    const fromRow = Math.max(0, Math.floor((y - radius) * rows));
    const toRow = Math.min(rows - 1, Math.ceil((y + radius) * rows));
    for (let row = fromRow; row <= toRow; row++) {
      for (let col = fromCol; col <= toCol; col++) {
        const ox = ((col + 0.5) / cols - x) * aspect;
        const oy = (row + 0.5) / rows - y;
        const t = 1 - (ox * ox + oy * oy) / (radius * radius);
        if (t <= 0) continue;
        const i = (row * cols + col) * 2;
        const px = field[i] + dx * t * t * 3.2;
        const py = field[i + 1] + dy * t * t * 3.2;
        const length = Math.hypot(px, py);
        const limit = 0.4;
        const k = length > 0 ? (limit * Math.tanh(length / limit)) / length : 0;
        field[i] = px * k;
        field[i + 1] = py * k;
      }
    }
    state.fieldActive = true;
  };

  const relaxField = (dt) => {
    const { cols, rows, field, scratch } = state;
    const decay = Math.exp(-dt * 1.4);
    let peak = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const i = (row * cols + col) * 2;
        const l = (row * cols + Math.max(0, col - 1)) * 2;
        const r = (row * cols + Math.min(cols - 1, col + 1)) * 2;
        const u = (Math.max(0, row - 1) * cols + col) * 2;
        const b = (Math.min(rows - 1, row + 1) * cols + col) * 2;
        for (let c = 0; c < 2; c++) {
          const value = (field[i + c] * 12 + field[l + c] + field[r + c] + field[u + c] + field[b + c]) / 16;
          scratch[i + c] = value * decay;
          peak = Math.max(peak, Math.abs(scratch[i + c]));
        }
      }
    }
    field.set(scratch);
    if (peak < 0.0004) {
      field.fill(0);
      state.fieldActive = false;
    }
  };

  const render = () => {
    if (disposed || contextLost || !resources) return;
    const s = settings;
    const { uniforms } = resources;
    resolveColor(s);
    layoutField();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resources.fieldTexture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, state.cols, state.rows, gl.RG, gl.FLOAT, state.field);
    swirlData.fill(0);
    state.swirls.forEach((swirl, k) => {
      const radius = 0.21 * (1 + 0.4 * swirl.age);
      const ease = Math.exp(-swirl.age * 1.35) - Math.exp(-swirl.age * 10);
      const fade = Math.min(1, (SWIRL_LIFE - swirl.age) / 0.8);
      swirlData.set([swirl.x, swirl.y, radius, 3 * ease * fade * (0.21 / radius) ** 2], k * 4);
    });
    gl.uniform2f(uniforms.uResolution, state.width, state.height);
    gl.uniform1f(uniforms.uTime, state.phase);
    gl.uniform3f(uniforms.uColor, state.color[0], state.color[1], state.color[2]);
    gl.uniform2f(uniforms.uMouse, state.mouse[0], state.mouse[1]);
    gl.uniform1f(uniforms.uAmplitude, s.amplitude);
    gl.uniform1f(uniforms.uScale, s.scale);
    gl.uniform1f(uniforms.uRotation, (s.rotation * Math.PI) / 180);
    gl.uniform1i(uniforms.uDetail, s.detail);
    gl.uniform1f(uniforms.uWarp, s.warp);
    gl.uniform1f(uniforms.uHue, (s.hueShift * Math.PI) / 180);
    gl.uniform1f(uniforms.uSaturation, s.saturation);
    gl.uniform1f(uniforms.uBrightness, s.brightness);
    gl.uniform1f(uniforms.uContrast, s.contrast);
    gl.uniform1f(uniforms.uGrain, s.grain);
    gl.uniform1f(uniforms.uSeed, state.seed);
    gl.uniform1f(uniforms.uFade, s.fade);
    gl.uniform1f(uniforms.uOpacity, s.opacity);
    gl.uniform1f(uniforms.uStir, s.mouseReact ? s.stir : 0);
    gl.uniform3f(uniforms.uPointer, pointer.x, pointer.y, s.mouseReact ? state.presence : 0);
    gl.uniform1f(uniforms.uSheen, s.sheen);
    gl.uniform4fv(uniforms.uSwirls, swirlData);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const cancelFrame = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const scheduleFrame = () => {
    if (rafId || disposed || contextLost || !visible) return;
    rafId = requestAnimationFrame(frame);
  };

  const frame = (now) => {
    rafId = 0;
    if (disposed || contextLost || !visible) return;
    const s = settings;
    const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 1 / 60;
    lastTime = now;
    const moving = !s.paused && !reduceMotion;
    if (moving) state.phase += dt * s.speed;
    const target = s.mouseReact && pointer.tracked ? [pointer.x, pointer.y] : [0.5, 0.5];
    const follow = 1 - Math.exp(-dt * 5);
    state.mouse[0] += (target[0] - state.mouse[0]) * follow;
    state.mouse[1] += (target[1] - state.mouse[1]) * follow;
    state.presence += ((pointer.inside ? 1 : 0) - state.presence) * (1 - Math.exp(-dt * 4));
    if (state.fieldActive) relaxField(dt);
    state.swirls = state.swirls.filter((swirl) => (swirl.age += dt) < SWIRL_LIFE);
    if (s.grain > 0 && moving) state.seed = Math.floor(now / 42) % 997;
    render();
    const settling =
      Math.abs(target[0] - state.mouse[0]) > 0.0005 ||
      Math.abs(target[1] - state.mouse[1]) > 0.0005 ||
      Math.abs((pointer.inside ? 1 : 0) - state.presence) > 0.002;
    if (moving || settling || state.fieldActive || state.swirls.length) {
      scheduleFrame();
    } else {
      lastTime = 0;
    }
  };

  const locate = (event) => {
    const rect = root.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / Math.max(1, rect.width),
      y: 1 - (event.clientY - rect.top) / Math.max(1, rect.height),
    };
  };

  const onPointerMove = (event) => {
    const s = settings;
    const { x, y } = locate(event);
    const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    if (inside && s.mouseReact && !reduceMotion && pointer.inside && s.stir > 0) {
      brush(x, y, x - pointer.x, y - pointer.y);
    }
    pointer.x = x;
    pointer.y = y;
    pointer.inside = inside;
    if (inside) pointer.tracked = true;
    scheduleFrame();
  };

  const onPointerLeave = () => {
    pointer.inside = false;
    scheduleFrame();
  };

  const onPointerDown = (event) => {
    const s = settings;
    if (!s.clickSwirl || reduceMotion) return;
    const { x, y } = locate(event);
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    if (state.swirls.length >= MAX_SWIRLS) {
      if (state.swirls[0].age < SWIRL_LIFE - 0.4) return;
      state.swirls.shift();
    }
    state.swirls.push({ x, y, age: 0 });
    scheduleFrame();
  };

  const resize = () => {
    const s = settings;
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * s.resolution;
    state.width = Math.max(1, root.clientWidth);
    state.height = Math.max(1, root.clientHeight);
    const nextWidth = Math.max(1, Math.round(state.width * dpr));
    const nextHeight = Math.max(1, Math.round(state.height * dpr));
    if (canvas.width !== nextWidth) canvas.width = nextWidth;
    if (canvas.height !== nextHeight) canvas.height = nextHeight;
    render();
    scheduleFrame();
  };

  const onContextLost = (event) => {
    // Required so the browser can deliver webglcontextrestored later.
    event.preventDefault();
    contextLost = true;
    cancelFrame();
  };

  const onContextRestored = () => {
    if (disposed) return;
    contextLost = false;
    // Every object owned by the lost context is invalid; rebuild the full
    // program / buffer / texture set and restart the loop.
    state.cols = 0;
    state.rows = 0;
    state.field = new Float32Array(0);
    state.scratch = new Float32Array(0);
    state.fieldActive = false;
    const rebuilt = buildResources();
    if (!rebuilt) {
      contextLost = true;
      return;
    }
    resources = rebuilt;
    lastTime = 0;
    resize();
  };

  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(root);
  const intersectionObserver = new IntersectionObserver((entries) => {
    visible = entries.some((entry) => entry.isIntersecting);
    if (visible) {
      lastTime = 0;
      scheduleFrame();
    }
  });
  intersectionObserver.observe(root);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerdown', onPointerDown, { passive: true });
  document.documentElement.addEventListener('pointerleave', onPointerLeave);

  resize();

  return {
    /** Apply a new normalized settings snapshot; the next frame renders it. */
    update(nextSettings) {
      settings = nextSettings;
      if (disposed || contextLost) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2) * settings.resolution;
      const nextWidth = Math.max(1, Math.round(state.width * dpr));
      const nextHeight = Math.max(1, Math.round(state.height * dpr));
      if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
        resize();
      } else {
        scheduleFrame();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelFrame();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      document.documentElement.removeEventListener('pointerleave', onPointerLeave);
      releaseResources(resources);
      resources = null;
    },
  };
};

const Iridescence = ({
  color = [1, 1, 1],
  speed = 1,
  amplitude = 0.1,
  mouseReact = true,
  scale = 1,
  detail = 8,
  rotation = 0,
  warp = 1,
  hueShift = 0,
  saturation = 1,
  brightness = 1.5,
  contrast = 1,
  stir = 0.5,
  sheen = 0.3,
  clickSwirl = true,
  grain = 0,
  fade = 0,
  opacity = 1,
  resolution = 1,
  paused = false,
  className = '',
  style,
}) => {
  const rootRef = useRef(null);
  const canvasRef = useRef(null);
  const controllerRef = useRef(null);

  const settingsRef = useRef(
    normalizeSettings({
      color,
      speed,
      amplitude,
      mouseReact,
      scale,
      detail,
      rotation,
      warp,
      hueShift,
      saturation,
      brightness,
      contrast,
      stir,
      sheen,
      clickSwirl,
      grain,
      fade,
      opacity,
      resolution,
      paused,
    })
  );
  settingsRef.current = normalizeSettings({
    color,
    speed,
    amplitude,
    mouseReact,
    scale,
    detail,
    rotation,
    warp,
    hueShift,
    saturation,
    brightness,
    contrast,
    stir,
    sheen,
    clickSwirl,
    grain,
    fade,
    opacity,
    resolution,
    paused,
  });

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    if (!root || !canvas) return undefined;
    const controller = createIridescenceController(canvas, root, settingsRef.current);
    controllerRef.current = controller;
    return () => {
      controller?.dispose();
      controllerRef.current = null;
    };
    // The controller owns the GL context for the canvas lifetime; all live
    // parameters are pushed through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Runs after every render (including mount): forward the latest props so
  // color / brightness / contrast / detail / scale / speed changes are picked
  // up by the very next animation frame.
  useEffect(() => {
    controllerRef.current?.update(settingsRef.current);
  });

  return (
    <div ref={rootRef} className={`iridescence-container${className ? ` ${className}` : ''}`} style={style}>
      <canvas ref={canvasRef} className="iridescence-canvas" aria-hidden="true" />
    </div>
  );
};

export default Iridescence;
