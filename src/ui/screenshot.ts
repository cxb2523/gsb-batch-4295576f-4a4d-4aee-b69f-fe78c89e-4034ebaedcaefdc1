import {
  LinearFilter,
  RGBAFormat,
  RenderTarget,
  UnsignedByteType,
  type PerspectiveCamera,
  type Scene,
  type WebGPURenderer,
} from 'three/webgpu';
import { showToast } from './notify';

// The exported PNG is encoded in the browser from the GPU readback. We deliberately
// render the capture through the renderer's own output path (the same internal
// linear target + ACES tone mapping + sRGB output pass used for the canvas), so the
// pixels are exactly what the user sees. The canvas size / pixel ratio are never
// touched: the capture target matches the current drawing buffer instead.

export interface OceanScreenshotHandle {
  request: () => void;
  readonly busy: boolean;
  readonly queued: number;
}

declare global {
  interface Window {
    /** Diagnostics / automation hook for the screenshot exporter. */
    __oceanScreenshot?: OceanScreenshotHandle;
  }
}

interface CaptureFrame {
  target: RenderTarget;
  width: number;
  height: number;
  /** Bytes per row in the GPU readback buffer (WebGPU aligns rows to 256 bytes). */
  rowBytes: number;
}

const PNG_PREFIX = 'webgpu-ocean-';

function timestamp(): string {
  const d = new Date();
  const pad = (n: number, len = 2): string => String(n).padStart(len, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  // The anchor must be in the document for Firefox/Safari to honour the click.
  anchor.style.position = 'fixed';
  anchor.style.opacity = '0';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoke after the download has started; a delay also covers slow browser hand-off.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Never let a stalled GPU map or a misbehaving encoder wedge the serialized queue:
// one failed/timed-out export releases the pipeline so later clicks still work.
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// Encode tightly packed top-down RGBA bytes as a PNG through a 2D canvas. Going
// through the browser encoder means the file is a standard PNG and any encoder
// failure surfaces as a rejected promise / null blob.
async function encodePng(rgba: Uint8Array, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('2D canvas context is unavailable for PNG encoding.');

  const image = ctx.createImageData(width, height);
  image.data.set(rgba);
  ctx.putImageData(image, 0, 0);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null || blob.size === 0) {
        reject(new Error('PNG encoder returned an empty image.'));
        return;
      }
      resolve(blob);
    }, 'image/png');
  });
}

export class ScreenshotExporter implements OceanScreenshotHandle {
  private queue: number[] = [];
  private working = false;
  private nextId = 1;

  // One reusable capture target, kept at the current drawing-buffer size. It is only
  // re-rendered by the serialized pipeline, so an in-flight readback can never be
  // overwritten by a later click (no interleaved frames).
  private target: RenderTarget | null = null;
  private targetWidth = 0;
  private targetHeight = 0;
  private disposed = false;

  constructor(private readonly renderer: WebGPURenderer) {}

  get busy(): boolean {
    return this.working;
  }

  get queued(): number {
    return this.queue.length;
  }

  /**
   * Request one export. Safe to call from a button or key handler at any rate;
   * requests are serialized and each is captured on its own animation frame using
   * that frame's uniform/texture state.
   */
  request(): void {
    if (this.disposed) return;
    this.queue.push(this.nextId++);
  }

  /**
   * Must be called once per animation frame immediately after the main frame has
   * been rendered. Starts the next queued capture synchronously inside the frame
   * callback so it shares the exact sim result and uniform values of the visible
   * frame; readback/encoding continue asynchronously while the loop keeps running.
   */
  tick(scene: Scene, camera: PerspectiveCamera): void {
    if (this.disposed || this.working || this.queue.length === 0) return;
    const id = this.queue.shift()!;
    this.working = true;

    let frame: CaptureFrame | null = null;
    try {
      frame = this.captureFrame(scene, camera);
    } catch (err) {
      this.working = false;
      this.fail(err, id);
      return;
    }

    void this.process(id, frame).then(
      () => {
        this.working = false;
      },
      (err: unknown) => {
        this.working = false;
        this.fail(err, id);
      },
    );
  }

  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    this.target?.dispose();
    this.target = null;
  }

  private fail(err: unknown, id: number): void {
    console.error(`[ocean-screenshot] export #${id} failed:`, err);
    const reason = err instanceof Error ? err.message : String(err);
    showToast(`Screenshot export failed: ${reason} The render loop is unaffected.`, 'error', 0);
  }

  // Render the current scene into the capture target using the SAME output
  // configuration as the on-screen frame. We temporarily install the capture target
  // as the renderer's output target: the renderer then runs its normal path (scene
  // into the internal linear target with MSAA, then the ACES + exposure + sRGB
  // output quad into our target). Camera, canvas size, pixel ratio and all TSL
  // uniforms are untouched; the sim textures are the ones just written this frame.
  private captureFrame(scene: Scene, camera: PerspectiveCamera): CaptureFrame {
    const canvas = this.renderer.domElement;
    const width = Math.max(1, Math.floor(canvas.width));
    const height = Math.max(1, Math.floor(canvas.height));

    if (this.target === null || this.targetWidth !== width || this.targetHeight !== height) {
      this.target?.dispose();
      const target = new RenderTarget(width, height, {
        type: UnsignedByteType, // final sRGB bytes, 4 bytes/texel
        format: RGBAFormat,
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        generateMipmaps: false,
        samples: 0, // MSAA already happens in the shared internal framebuffer target
        depthBuffer: true,
        stencilBuffer: false,
      });
      this.target = target;
      this.targetWidth = width;
      this.targetHeight = height;
    }
    const target = this.target;

    const previousRenderTarget = this.renderer.getRenderTarget();
    const previousOutputTarget = this.renderer.getOutputRenderTarget();
    try {
      this.renderer.setOutputRenderTarget(target);
      this.renderer.setRenderTarget(target);
      this.renderer.render(scene, camera);
    } finally {
      // Restore the canvas as the output target no matter what. The renderer's
      // normal per-frame path leaves getRenderTarget() === null, which means the
      // default canvas framebuffer.
      this.renderer.setRenderTarget(previousRenderTarget);
      this.renderer.setOutputRenderTarget(previousOutputTarget);
    }

    const rowBytes = Math.ceil((width * 4) / 256) * 256; // WebGPU copy alignment
    return { target, width, height, rowBytes };
  }

  private async process(id: number, frame: CaptureFrame): Promise<void> {
    const { target, width, height, rowBytes } = frame;

    const raw = await withTimeout(
      this.renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height),
      20_000,
      'GPU readback timed out.',
    );
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
      throw new Error('GPU readback returned no pixels.');
    }

    // Remove the 256-byte row padding and orient top-down for ImageData/PNG.
    // WebGPU texture copies are stored with row 0 at the top, so no Y flip.
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const srcOffset = y * rowBytes;
      const dstOffset = y * width * 4;
      rgba.set(raw.subarray(srcOffset, srcOffset + width * 4), dstOffset);
    }

    // Sanity check: a successful readback must not be an entirely empty/black frame
    // (the ocean scene always has sky or water luminance).
    let nonZero = 0;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i - 3] !== 0 || rgba[i - 2] !== 0 || rgba[i - 1] !== 0) {
        nonZero++;
        if (nonZero > 64) break;
      }
    }
    if (nonZero === 0) throw new Error('GPU readback is empty (all pixels black).');

    const blob = await withTimeout(encodePng(rgba, width, height), 15_000, 'PNG encoding timed out.');
    const filename = `${PNG_PREFIX}${timestamp()}.png`;
    downloadBlob(blob, filename);
    showToast(`Saved ${filename} (${width}×${height})`, 'success', 3600);
    console.info(`[ocean-screenshot] export #${id} saved ${filename} (${blob.size} bytes)`);
  }
}
