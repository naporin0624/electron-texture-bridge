import Module from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `preview-preload.js` ships verbatim to dist/assets/ and runs only as an
// Electron preload, so it is tested as-is instead of being restructured.
// Vitest gives the asset a real Node `require`, so `require("electron")` and
// `require("../client/index.cjs")` are answered by swapping `Module._load` for
// the duration of a test. Browser globals are stubbed with `vi.stubGlobal`.

type Loader = (request: string, parent: unknown, isMain: boolean) => unknown;
const nodeModule = Module as unknown as { _load: Loader };
const originalLoad = nodeModule._load;

const installRequireMocks = (mocks: Record<string, unknown>): void => {
  nodeModule._load = (request, parent, isMain) =>
    request in mocks ? mocks[request] : originalLoad(request, parent, isMain);
};

type Listener = () => void;

/** An EventTarget stand-in that keeps listeners so a test can fire them. */
const makeTarget = () => {
  const listeners = new Map<string, Listener[]>();
  return {
    addEventListener: vi.fn((type: string, listener: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    }),
    fire(type: string): void {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
};

const makeGPU = () => {
  const view = { kind: "view" };
  const context = {
    configure: vi.fn(),
    getCurrentTexture: vi.fn(() => ({ createView: () => view })),
  };
  const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() };
  const commandBuffer = { kind: "commandBuffer" };
  const encoder = { beginRenderPass: vi.fn(() => pass), finish: vi.fn(() => commandBuffer) };
  const device = {
    createShaderModule: vi.fn(() => ({ kind: "shader" })),
    createSampler: vi.fn(() => ({ kind: "sampler" })),
    createBindGroupLayout: vi.fn(() => ({ kind: "bindGroupLayout" })),
    createPipelineLayout: vi.fn(() => ({ kind: "pipelineLayout" })),
    createRenderPipeline: vi.fn(() => ({ kind: "pipeline" })),
    importExternalTexture: vi.fn(() => ({ kind: "externalTexture" })),
    createBindGroup: vi.fn(() => ({ kind: "bindGroup" })),
    createCommandEncoder: vi.fn(() => encoder),
    queue: { submit: vi.fn() },
  };
  const adapter = { requestDevice: vi.fn(async () => device) };
  const gpu = {
    requestAdapter: vi.fn(async (): Promise<typeof adapter | null> => adapter),
    getPreferredCanvasFormat: vi.fn(() => "bgra8unorm"),
  };
  return { gpu, device, context, pass, encoder, commandBuffer, view };
};

type Consumer = {
  onFrame: (frame: { videoFrame: VideoFrameFake }) => void;
  onError: (err: unknown) => void;
};
type VideoFrameFake = { displayWidth: number; displayHeight: number };

const makeEnv = (options: { readyState?: string; search?: string } = {}) => {
  const fake = makeGPU();
  const canvas = { width: 0, height: 0, getContext: vi.fn(() => fake.context) };
  const info = { className: "", textContent: "" };
  const elementsByID = new Map<string, unknown>([
    ["preview", canvas],
    ["info", info],
  ]);
  const doc = {
    ...makeTarget(),
    readyState: options.readyState ?? "complete",
    getElementById: vi.fn((id: string) => elementsByID.get(id) ?? null),
  };
  const win = makeTarget();
  const receiver = { consume: vi.fn(), dispose: vi.fn() };
  const sharedTexture = { kind: "sharedTexture" };
  const electron = { ipcRenderer: { send: vi.fn() }, sharedTexture };
  const registry = { kind: "registry" };
  const client = {
    bindSharedTextureReceiver: vi.fn(() => receiver),
    createSharedTextureBindingRegistry: vi.fn(() => registry),
  };
  const clock = { now: 0 };
  return {
    fake,
    canvas,
    info,
    doc,
    win,
    receiver,
    sharedTexture,
    electron,
    client,
    registry,
    clock,
    search: options.search ?? "",
  };
};

type Env = ReturnType<typeof makeEnv>;

/** Install the env's globals and modules, then evaluate the preload once. */
const loadPreload = async (env: Env, options: { withGPU: boolean } = { withGPU: true }) => {
  installRequireMocks({ electron: env.electron, "../client/index.cjs": env.client });
  vi.stubGlobal("window", env.win);
  vi.stubGlobal("document", env.doc);
  vi.stubGlobal("navigator", { gpu: options.withGPU ? env.fake.gpu : undefined });
  vi.stubGlobal("location", { search: env.search });
  vi.stubGlobal("performance", { now: () => env.clock.now });
  vi.stubGlobal("GPUShaderStage", { FRAGMENT: 2 });
  vi.resetModules();
  // @ts-expect-error -- a plain CJS asset with no type declarations; only its side effects matter.
  await import("../assets/preview-preload.js");
};

/** The consumer the preload registered with `receiver.consume`. */
const registeredConsumer = (env: Env): Consumer => {
  const [call] = env.receiver.consume.mock.calls as unknown as [Consumer][];
  if (!call) throw new Error("no consumer registered");
  return call[0];
};

const frame = (displayWidth: number, displayHeight: number): VideoFrameFake => ({
  displayWidth,
  displayHeight,
});

const whenReady = (env: Env) =>
  vi.waitFor(() => expect(env.electron.ipcRenderer.send).toHaveBeenCalled());

const whenErrorShown = (env: Env) => vi.waitFor(() => expect(env.info.className).toBe("error"));

describe("preview-preload.js", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    nodeModule._load = originalLoad;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("receiver binding", () => {
    it("binds sharedTexture while the preload is evaluated, before the DOM is ready", async () => {
      const env = makeEnv({ readyState: "loading" });
      await loadPreload(env);

      expect(env.client.createSharedTextureBindingRegistry).toHaveBeenCalledOnce();
      expect(env.client.bindSharedTextureReceiver).toHaveBeenCalledExactlyOnceWith(
        env.sharedTexture,
        { registry: env.registry },
      );
      expect(env.doc.getElementById).not.toHaveBeenCalled();
    });

    it("disposes the binding once on beforeunload", async () => {
      const env = makeEnv();
      await loadPreload(env);

      expect(env.win.addEventListener).toHaveBeenCalledWith("beforeunload", expect.any(Function), {
        once: true,
      });
      expect(env.receiver.dispose).not.toHaveBeenCalled();
      env.win.fire("beforeunload");
      expect(env.receiver.dispose).toHaveBeenCalledOnce();
    });
  });

  describe("DOM readiness", () => {
    it("waits for DOMContentLoaded while the document is loading", async () => {
      const env = makeEnv({ readyState: "loading" });
      await loadPreload(env);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(env.doc.addEventListener).toHaveBeenCalledWith(
        "DOMContentLoaded",
        expect.any(Function),
        { once: true },
      );
      expect(env.receiver.consume).not.toHaveBeenCalled();

      env.doc.fire("DOMContentLoaded");
      await whenReady(env);
      expect(env.receiver.consume).toHaveBeenCalledOnce();
    });

    it("starts at once when the DOM is already parsed", async () => {
      const env = makeEnv({ readyState: "interactive" });
      await loadPreload(env);
      await whenReady(env);

      expect(env.doc.addEventListener).not.toHaveBeenCalled();
    });
  });

  describe("canvas size", () => {
    it("uses the ?w=&h= query", async () => {
      const env = makeEnv({ search: "?w=640&h=360" });
      await loadPreload(env);
      await whenReady(env);

      expect(env.canvas).toMatchObject({ width: 640, height: 360 });
    });

    it("falls back to 1920x1080 when the query is missing or not a number", async () => {
      const env = makeEnv({ search: "?w=abc" });
      await loadPreload(env);
      await whenReady(env);

      expect(env.canvas).toMatchObject({ width: 1920, height: 1080 });
    });
  });

  describe("WebGPU setup", () => {
    it("configures the canvas context and builds the external-texture pipeline", async () => {
      const env = makeEnv();
      const { device, context } = env.fake;
      await loadPreload(env);
      await whenReady(env);

      expect(env.canvas.getContext).toHaveBeenCalledWith("webgpu");
      expect(context.configure).toHaveBeenCalledWith({
        device,
        format: "bgra8unorm",
        alphaMode: "opaque",
      });
      const [[shader]] = device.createShaderModule.mock.calls as unknown as [[{ code: string }]];
      expect(shader.code).toContain("fn vertexMain");
      expect(shader.code).toContain("fn fragmentMain");
      expect(shader.code).toContain("texture_external");
      expect(device.createSampler).toHaveBeenCalledWith({
        magFilter: "linear",
        minFilter: "linear",
      });
      expect(device.createBindGroupLayout).toHaveBeenCalledWith({
        entries: [
          { binding: 0, visibility: 2, externalTexture: {} },
          { binding: 1, visibility: 2, sampler: {} },
        ],
      });
      expect(device.createPipelineLayout).toHaveBeenCalledWith({
        bindGroupLayouts: [{ kind: "bindGroupLayout" }],
      });
      expect(device.createRenderPipeline).toHaveBeenCalledWith({
        layout: { kind: "pipelineLayout" },
        vertex: { module: { kind: "shader" }, entryPoint: "vertexMain" },
        fragment: {
          module: { kind: "shader" },
          entryPoint: "fragmentMain",
          targets: [{ format: "bgra8unorm" }],
        },
        primitive: { topology: "triangle-list" },
      });
    });

    it("echoes the page token from the URL in its ack (#291)", async () => {
      const env = makeEnv({ search: "?w=640&h=360&t=7" });
      await loadPreload(env);
      await whenReady(env);

      expect(env.electron.ipcRenderer.send).toHaveBeenCalledExactlyOnceWith("preview-ready", 7);
    });

    it("acks with a null token when the URL has a malformed one", async () => {
      const env = makeEnv({ search: "?t=abc" });
      await loadPreload(env);
      await whenReady(env);

      expect(env.electron.ipcRenderer.send).toHaveBeenCalledExactlyOnceWith("preview-ready", null);
    });

    it("registers the consumer, then tells main it is ready", async () => {
      const env = makeEnv();
      await loadPreload(env);
      await whenReady(env);

      expect(env.info.textContent).toBe("WebGPU ready, waiting for frames...");
      expect(env.electron.ipcRenderer.send).toHaveBeenCalledExactlyOnceWith("preview-ready", null);
      const [consumeOrder] = env.receiver.consume.mock.invocationCallOrder;
      const [sendOrder] = env.electron.ipcRenderer.send.mock.invocationCallOrder;
      expect(consumeOrder).toBeLessThan(sendOrder ?? 0);
    });
  });

  describe("init errors", () => {
    it("shows an error when WebGPU is unavailable", async () => {
      const env = makeEnv();
      await loadPreload(env, { withGPU: false });
      await whenErrorShown(env);

      expect(env.info.textContent).toBe("WebGPU Error: WebGPU not supported");
      expect(env.electron.ipcRenderer.send).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith("[preview] init error:", expect.any(Error));
    });

    it("shows an error when no adapter is found", async () => {
      const env = makeEnv();
      env.fake.gpu.requestAdapter.mockResolvedValueOnce(null);
      await loadPreload(env);
      await whenErrorShown(env);

      expect(env.info.textContent).toBe("WebGPU Error: No GPU adapter found");
    });

    it("shows a non-Error rejection as text", async () => {
      const env = makeEnv();
      env.fake.gpu.requestAdapter.mockRejectedValueOnce("device lost");
      await loadPreload(env);
      await whenErrorShown(env);

      expect(env.info.textContent).toBe("WebGPU Error: device lost");
    });

    it("waits for the DOM before showing an error thrown while binding", async () => {
      const env = makeEnv({ readyState: "loading" });
      env.client.bindSharedTextureReceiver.mockImplementationOnce(() => {
        throw new Error("slot taken");
      });
      await loadPreload(env);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(env.doc.getElementById).not.toHaveBeenCalled();

      env.doc.fire("DOMContentLoaded");
      await whenErrorShown(env);
      expect(env.info.textContent).toBe("WebGPU Error: slot taken");
    });
  });

  describe("frames", () => {
    it("draws each frame through the imported external texture", async () => {
      const env = makeEnv();
      const { device, pass, encoder, commandBuffer, view } = env.fake;
      await loadPreload(env);
      await whenReady(env);
      const videoFrame = frame(1280, 720);

      registeredConsumer(env).onFrame({ videoFrame });

      expect(device.importExternalTexture).toHaveBeenCalledWith({ source: videoFrame });
      expect(device.createBindGroup).toHaveBeenCalledWith({
        layout: { kind: "bindGroupLayout" },
        entries: [
          { binding: 0, resource: { kind: "externalTexture" } },
          { binding: 1, resource: { kind: "sampler" } },
        ],
      });
      expect(encoder.beginRenderPass).toHaveBeenCalledWith({
        colorAttachments: [
          {
            view,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      expect(pass.setPipeline).toHaveBeenCalledWith({ kind: "pipeline" });
      expect(pass.setBindGroup).toHaveBeenCalledWith(0, { kind: "bindGroup" });
      expect(pass.draw).toHaveBeenCalledWith(3);
      expect(pass.end).toHaveBeenCalledOnce();
      expect(device.queue.submit).toHaveBeenCalledWith([commandBuffer]);
    });

    it("recomputes FPS once per second and shows it with the frame size", async () => {
      const env = makeEnv();
      await loadPreload(env);
      await whenReady(env);
      const consumer = registeredConsumer(env);
      const showAt = (now: number): string => {
        env.clock.now = now;
        consumer.onFrame({ videoFrame: frame(1280, 720) });
        return env.info.textContent;
      };

      expect(showAt(500)).toBe("GPU Zero-Copy | FPS: 0.0 | 1280x720");
      expect(showAt(1000)).toBe("GPU Zero-Copy | FPS: 2.0 | 1280x720");
      expect(showAt(1500)).toBe("GPU Zero-Copy | FPS: 2.0 | 1280x720");
      expect(showAt(1999)).toBe("GPU Zero-Copy | FPS: 2.0 | 1280x720");
      expect(showAt(2000)).toBe("GPU Zero-Copy | FPS: 3.0 | 1280x720");
    });

    it("logs render errors without touching the info text", async () => {
      const env = makeEnv();
      await loadPreload(env);
      await whenReady(env);
      const err = new Error("lost");

      registeredConsumer(env).onError(err);

      expect(console.error).toHaveBeenCalledWith("[preview] render error:", err);
      expect(env.info.textContent).toBe("WebGPU ready, waiting for frames...");
    });
  });
});
