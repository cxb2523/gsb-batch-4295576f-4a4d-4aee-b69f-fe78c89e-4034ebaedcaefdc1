import { render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import Iridescence from "@/components/Iridescence"
import { WebglBackground } from "@/components/webgl-background"

/* -------------------------------------------------------------------------- */
/* Controllable fake WebGL2 context                                            */
/* -------------------------------------------------------------------------- */

interface FakeHandle {
  kind: string
  id: number
}

/** Minimal WebGL2-like context: every GL entry point is a recorded vi.fn. */
function createFakeWebGL2(): Record<string, any> {
  let nextId = 0
  const handle = (kind: string): FakeHandle => ({ kind, id: ++nextId })

  const constants = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8826,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RG16F: 0x822d,
    RG: 0x1903,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
  }

  const gl: Record<string, any> = {
    ...constants,

    createShader: vi.fn((type: number) => handle(type === constants.VERTEX_SHADER ? "vertex-shader" : "fragment-shader")),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn((_shader: FakeHandle, pname: number) => pname === constants.COMPILE_STATUS),
    deleteShader: vi.fn(),

    createProgram: vi.fn(() => handle("program")),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn((_program: FakeHandle, pname: number) => pname === constants.LINK_STATUS),
    useProgram: vi.fn(),
    deleteProgram: vi.fn(),

    createBuffer: vi.fn(() => handle("buffer")),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer: vi.fn(),
    getAttribLocation: vi.fn((_program: FakeHandle, name: string) => (name === "aPosition" ? 0 : -1)),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),

    getUniformLocation: vi.fn((_program: FakeHandle, name: string) => name),

    createTexture: vi.fn(() => handle("texture")),
    activeTexture: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    deleteTexture: vi.fn(),

    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform2f: vi.fn(),
    uniform3f: vi.fn(),
    uniform4fv: vi.fn(),

    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    drawArrays: vi.fn(),
  }

  return gl
}

type FakeGL = Record<string, any>

function createFake2DContext(pixel: [number, number, number, number] = [255, 255, 255, 255]) {
  return {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "",
    getImageData: vi.fn(() => ({ data: pixel })),
  }
}

/* -------------------------------------------------------------------------- */
/* Manual requestAnimationFrame scheduler (frames only run when we flush)      */
/* -------------------------------------------------------------------------- */

interface RafScheduler {
  request: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  flush: (frames?: number) => void
  queue: Map<number, FrameRequestCallback>
}

function createRafScheduler(): RafScheduler {
  const queue = new Map<number, FrameRequestCallback>()
  let nextId = 0
  let clock = 0

  const request = vi.fn((callback: FrameRequestCallback) => {
    const id = ++nextId
    queue.set(id, callback)
    return id
  })
  const cancel = vi.fn((id: number) => {
    queue.delete(id)
  })
  const flush = (frames = 1) => {
    for (let i = 0; i < frames; i += 1) {
      clock += 16.6667
      const entries = Array.from(queue.entries())
      queue.clear()
      for (const [, callback] of entries) callback(clock)
    }
  }

  return { request, cancel, flush, queue }
}

/* -------------------------------------------------------------------------- */
/* Observer mocks with instance tracking                                       */
/* -------------------------------------------------------------------------- */

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  readonly observe = vi.fn()
  readonly unobserve = vi.fn()
  readonly disconnect = vi.fn()
  constructor(_callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this)
  }
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = []
  readonly observe = vi.fn()
  readonly unobserve = vi.fn()
  readonly disconnect = vi.fn()
  constructor(_callback: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this)
  }
}

const matchMediaMock = vi.fn((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: vi.fn(),
  removeListener: vi.fn(),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  dispatchEvent: vi.fn(),
}))

/* -------------------------------------------------------------------------- */
/* Test harness state                                                          */
/* -------------------------------------------------------------------------- */

const UNIFORM_COUNT_PER_BUILD = 22

let gl: FakeGL
let ctx2d: ReturnType<typeof createFake2DContext>
let raf: RafScheduler
let getContextMock: ReturnType<typeof vi.fn>
let originalGetContext: typeof HTMLCanvasElement.prototype.getContext
let originalRaf: typeof globalThis.requestAnimationFrame
let originalCaf: typeof globalThis.cancelAnimationFrame

function lastUniformCall(name: string, method: "uniform1f" | "uniform1i" | "uniform2f" | "uniform3f") {
  const calls = gl[method].mock.calls as unknown as unknown[][]
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i][0] === name) return calls[i]
  }
  return undefined
}

function getCanvas(container: HTMLElement): HTMLCanvasElement {
  const canvas = container.querySelector("canvas")
  if (!canvas) throw new Error("Expected the Iridescence canvas to be rendered")
  return canvas as HTMLCanvasElement
}

/** The component also asks a detached probe canvas for a 2d context; count only WebGL2 requests. */
function webgl2ContextRequests() {
  return getContextMock.mock.calls.filter((call) => call[0] === "webgl2")
}

beforeEach(() => {
  gl = createFakeWebGL2()
  ctx2d = createFake2DContext()

  getContextMock = vi.fn((contextId: string) => {
    if (contextId === "webgl2" || contextId === "webgl") return gl
    if (contextId === "2d") return ctx2d
    return null
  })
  originalGetContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = getContextMock as unknown as typeof HTMLCanvasElement.prototype.getContext

  raf = createRafScheduler()
  originalRaf = globalThis.requestAnimationFrame
  originalCaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = raf.request as unknown as typeof globalThis.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancel as unknown as typeof globalThis.cancelAnimationFrame
  window.requestAnimationFrame = raf.request as unknown as typeof window.requestAnimationFrame
  window.cancelAnimationFrame = raf.cancel as unknown as typeof window.cancelAnimationFrame

  MockResizeObserver.instances = []
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
  window.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
  MockIntersectionObserver.instances = []
  globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver
  window.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver

  Object.defineProperty(window, "matchMedia", {
    value: matchMediaMock,
    configurable: true,
    writable: true,
  })
  matchMediaMock.mockClear()
})

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext
  globalThis.requestAnimationFrame = originalRaf
  globalThis.cancelAnimationFrame = originalCaf
  window.requestAnimationFrame = originalRaf
  window.cancelAnimationFrame = originalCaf
  vi.restoreAllMocks()
})

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe("Iridescence parameter reactivity", () => {
  it("requests a single webgl2 context and renders mount values immediately", () => {
    const { container } = render(
      <Iridescence color={[1, 1, 1]} brightness={0.55} contrast={2.2} detail={12} scale={1.1} speed={0.75} />,
    )
    const canvas = getCanvas(container)

    expect(canvas).toBeInTheDocument()
    expect(webgl2ContextRequests()).toHaveLength(1)
    expect(getContextMock.mock.calls[0][0]).toBe("webgl2")

    // The initial resize() renders one frame synchronously with mount props.
    expect(gl.drawArrays).toHaveBeenCalledTimes(1)
    expect(lastUniformCall("uBrightness", "uniform1f")?.[1]).toBeCloseTo(0.55)
    expect(lastUniformCall("uContrast", "uniform1f")?.[1]).toBeCloseTo(2.2)
    expect(lastUniformCall("uDetail", "uniform1i")?.[1]).toBe(12)
    expect(lastUniformCall("uScale", "uniform1f")?.[1]).toBeCloseTo(1.1)
    expect(lastUniformCall("uColor", "uniform3f")).toEqual(["uColor", 1, 1, 1])
  })

  it("uses updated color, brightness, contrast, detail, scale and speed on the next frame", () => {
    const { container, rerender } = render(
      <Iridescence color={[1, 1, 1]} brightness={0.55} contrast={2.2} detail={12} scale={1.1} speed={0.75} />,
    )

    // Mount's synchronous render + one pending frame are already scheduled.
    expect(gl.drawArrays).toHaveBeenCalledTimes(1)

    rerender(
      <Iridescence color={[0.1, 0.2, 0.3]} brightness={0.25} contrast={3.5} detail={5} scale={2.25} speed={2} />,
    )

    // Parameter updates must not re-request the context or rebuild resources.
    expect(webgl2ContextRequests()).toHaveLength(1)
    expect(gl.createShader).toHaveBeenCalledTimes(2)
    expect(gl.createProgram).toHaveBeenCalledTimes(1)
    expect(gl.createBuffer).toHaveBeenCalledTimes(1)
    expect(gl.createTexture).toHaveBeenCalledTimes(1)
    // The update itself only wakes the loop; no extra synchronous draw.
    expect(gl.drawArrays).toHaveBeenCalledTimes(1)

    raf.flush(1)

    // Exactly one new frame was rendered with the new snapshot.
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)

    expect(lastUniformCall("uColor", "uniform3f")?.slice(1)).toEqual([0.1, 0.2, 0.3])
    expect(lastUniformCall("uBrightness", "uniform1f")?.[1]).toBeCloseTo(0.25)
    expect(lastUniformCall("uContrast", "uniform1f")?.[1]).toBeCloseTo(3.5)
    expect(lastUniformCall("uDetail", "uniform1i")?.[1]).toBe(5)
    expect(lastUniformCall("uScale", "uniform1f")?.[1]).toBeCloseTo(2.25)
    // First animated frame uses dt = 1/60; phase advances by dt * new speed.
    expect(lastUniformCall("uTime", "uniform1f")?.[1]).toBeCloseTo((1 / 60) * 2, 5)
  })

  it("parses and applies a changed string color through the 2d probe", () => {
    const { rerender } = render(<Iridescence color="#ffffff" brightness={1} contrast={1} />)

    ctx2d.getImageData.mockReturnValue({ data: [255, 136, 0, 255] })
    rerender(<Iridescence color="#ff8800" brightness={1} contrast={1} />)
    raf.flush(1)

    const colorCall = lastUniformCall("uColor", "uniform3f")
    expect(colorCall?.slice(1).map((value) => Number(value).toFixed(3))).toEqual(["1.000", "0.533", "0.000"])
  })
})

describe("WebglBackground wrapper", () => {
  it("forwards live prop changes to the Iridescence renderer", () => {
    const { rerender } = render(
      <WebglBackground color={[0.2, 0.4, 0.8]} brightness={0.9} contrast={1.7} detail={6} scale={2} speed={1.5} />,
    )

    expect(lastUniformCall("uBrightness", "uniform1f")?.[1]).toBeCloseTo(0.9)
    expect(lastUniformCall("uContrast", "uniform1f")?.[1]).toBeCloseTo(1.7)
    expect(lastUniformCall("uDetail", "uniform1i")?.[1]).toBe(6)
    expect(lastUniformCall("uScale", "uniform1f")?.[1]).toBeCloseTo(2)
    expect(lastUniformCall("uColor", "uniform3f")?.slice(1)).toEqual([0.2, 0.4, 0.8])

    rerender(
      <WebglBackground color={[0.8, 0.2, 0.1]} brightness={0.1} contrast={4} detail={3} scale={0.5} speed={0} />,
    )
    raf.flush(1)

    expect(lastUniformCall("uBrightness", "uniform1f")?.[1]).toBeCloseTo(0.1)
    expect(lastUniformCall("uContrast", "uniform1f")?.[1]).toBeCloseTo(4)
    expect(lastUniformCall("uDetail", "uniform1i")?.[1]).toBe(3)
    expect(lastUniformCall("uScale", "uniform1f")?.[1]).toBeCloseTo(0.5)
    expect(lastUniformCall("uColor", "uniform3f")?.slice(1)).toEqual([0.8, 0.2, 0.1])
  })
})

describe("WebGL2 context loss and restore", () => {
  it("prevents the default action and stops drawing after webglcontextlost", () => {
    const { container } = render(
      <Iridescence color={[1, 1, 1]} brightness={0.55} contrast={2.2} detail={12} scale={1.1} speed={0.75} />,
    )
    const canvas = getCanvas(container)

    // Initial synchronous frame + two flushed animation frames.
    raf.flush(2)
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    const pendingId = raf.queue.keys().next().value as number
    expect(pendingId).toBe(3)

    const lostEvent = new Event("webglcontextlost", { cancelable: true })
    canvas.dispatchEvent(lostEvent)

    // The handler must preventDefault so restoration remains possible.
    expect(lostEvent.defaultPrevented).toBe(true)
    // The pending animation frame is cancelled and the queue drained.
    expect(raf.cancel).toHaveBeenCalledWith(pendingId)
    expect(raf.queue.size).toBe(0)

    const uniformCallCount = gl.uniform1f.mock.calls.length
    raf.flush(5)

    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    expect(gl.uniform1f.mock.calls.length).toBe(uniformCallCount)
  })

  it("rebuilds shaders, program, buffer and texture on webglcontextrestored and resumes", () => {
    const { container } = render(
      <Iridescence color={[1, 1, 1]} brightness={0.55} contrast={2.2} detail={12} scale={1.1} speed={0.75} />,
    )
    const canvas = getCanvas(container)

    raf.flush(1)
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)

    const shaderCountBefore = gl.createShader.mock.calls.length
    const programCountBefore = gl.createProgram.mock.calls.length
    const bufferCountBefore = gl.createBuffer.mock.calls.length
    const textureCountBefore = gl.createTexture.mock.calls.length
    const uniformLocationCountBefore = gl.getUniformLocation.mock.calls.length
    const texImageCountBefore = gl.texImage2D.mock.calls.length

    const oldShaderHandles = gl.createShader.mock.results.map((result: { value: unknown }) => result.value)
    const oldProgram = gl.createProgram.mock.results[0]?.value
    const oldBuffer = gl.createBuffer.mock.results[0]?.value
    const oldTexture = gl.createTexture.mock.results[0]?.value

    canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }))
    raf.flush(2)
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)

    canvas.dispatchEvent(new Event("webglcontextrestored"))

    // Every GPU resource is recreated from scratch.
    expect(gl.createShader).toHaveBeenCalledTimes(shaderCountBefore + 2)
    expect(gl.createProgram).toHaveBeenCalledTimes(programCountBefore + 1)
    expect(gl.createBuffer).toHaveBeenCalledTimes(bufferCountBefore + 1)
    expect(gl.createTexture).toHaveBeenCalledTimes(textureCountBefore + 1)
    expect(gl.getUniformLocation).toHaveBeenCalledTimes(uniformLocationCountBefore + UNIFORM_COUNT_PER_BUILD)
    expect(gl.texImage2D).toHaveBeenCalledTimes(texImageCountBefore + 1)

    const newShaderHandles = gl.createShader.mock.results.slice(-2).map((result: { value: unknown }) => result.value)
    expect(newShaderHandles[0]).not.toBe(oldShaderHandles[0])
    expect(gl.createProgram.mock.results.at(-1)?.value).not.toBe(oldProgram)
    expect(gl.createBuffer.mock.results.at(-1)?.value).not.toBe(oldBuffer)
    expect(gl.createTexture.mock.results.at(-1)?.value).not.toBe(oldTexture)

    // The restore path renders one frame synchronously and schedules another.
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    expect(lastUniformCall("uBrightness", "uniform1f")?.[1]).toBeCloseTo(0.55)

    raf.flush(1)
    expect(gl.drawArrays).toHaveBeenCalledTimes(4)
    expect(lastUniformCall("uDetail", "uniform1i")?.[1]).toBe(12)
  })
})

describe("Iridescence unmount cleanup", () => {
  it("deletes GPU resources, disconnects observers and removes every listener", () => {
    const { container, unmount } = render(<Iridescence color={[1, 1, 1]} />)
    const canvas = getCanvas(container)

    raf.flush(2)
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    const pendingId = raf.queue.keys().next().value as number
    expect(pendingId).toBe(3)

    const shaderHandles = gl.createShader.mock.results.map((result: { value: unknown }) => result.value)
    const programHandle = gl.createProgram.mock.results[0]?.value
    const bufferHandle = gl.createBuffer.mock.results[0]?.value
    const textureHandle = gl.createTexture.mock.results[0]?.value
    const resizeObserver = MockResizeObserver.instances[0]
    const intersectionObserver = MockIntersectionObserver.instances[0]
    expect(resizeObserver).toBeDefined()
    expect(intersectionObserver).toBeDefined()

    const canvasRemoveSpy = vi.spyOn(canvas, "removeEventListener")
    const windowRemoveSpy = vi.spyOn(window, "removeEventListener")
    const documentRemoveSpy = vi.spyOn(document.documentElement, "removeEventListener")

    unmount()

    // All GPU handles created for the live context are released exactly once.
    expect(gl.deleteTexture).toHaveBeenCalledWith(textureHandle)
    expect(gl.deleteBuffer).toHaveBeenCalledWith(bufferHandle)
    expect(gl.deleteProgram).toHaveBeenCalledWith(programHandle)
    expect(gl.deleteShader).toHaveBeenCalledWith(shaderHandles[0])
    expect(gl.deleteShader).toHaveBeenCalledWith(shaderHandles[1])
    expect(gl.deleteTexture).toHaveBeenCalledTimes(1)
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1)
    expect(gl.deleteShader).toHaveBeenCalledTimes(2)

    // Observers are disconnected.
    expect(resizeObserver.disconnect).toHaveBeenCalledTimes(1)
    expect(intersectionObserver.disconnect).toHaveBeenCalledTimes(1)

    // Canvas context lifecycle listeners are removed.
    expect(canvasRemoveSpy).toHaveBeenCalledWith("webglcontextlost", expect.any(Function))
    expect(canvasRemoveSpy).toHaveBeenCalledWith("webglcontextrestored", expect.any(Function))

    // Global pointer listeners are removed.
    expect(windowRemoveSpy).toHaveBeenCalledWith("pointermove", expect.any(Function))
    expect(windowRemoveSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function))
    expect(documentRemoveSpy).toHaveBeenCalledWith("pointerleave", expect.any(Function))

    // The pending animation frame is cancelled.
    expect(raf.cancel).toHaveBeenCalledWith(pendingId)
    expect(raf.queue.size).toBe(0)

    // No frame may be rendered after unmount.
    const drawsAfterUnmount = gl.drawArrays.mock.calls.length
    raf.flush(3)
    expect(gl.drawArrays).toHaveBeenCalledTimes(drawsAfterUnmount)
  })
})
