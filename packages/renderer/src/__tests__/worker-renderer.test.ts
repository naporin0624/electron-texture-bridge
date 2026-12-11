import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerRenderer } from "../client/index";

// The renderer tests run in node, so the DOM pieces createWorkerRenderer
// touches (document, canvas, ResizeObserver) are stubbed by hand instead of
// pulling in jsdom / happy-dom.

type ResizeCallback = (entries: { contentRect: { width: number; height: number } }[]) => void;

/** Records every ResizeObserver the code under test constructs. */
const observers: FakeResizeObserver[] = [];

class FakeResizeObserver {
  readonly callback: ResizeCallback;
  readonly observe = vi.fn();
  readonly disconnect = vi.fn();
  constructor(callback: ResizeCallback) {
    this.callback = callback;
    observers.push(this);
  }
  /** Fire the callback as if the canvas had this content size. */
  fire(width: number, height: number): void {
    this.callback([{ contentRect: { width, height } }]);
  }
}

const makeCanvas = () => {
  const offscreen = { kind: "offscreen" };
  return {
    width: 0,
    height: 0,
    offscreen,
    transferControlToOffscreen: vi.fn(() => offscreen),
  };
};

type FakeCanvas = ReturnType<typeof makeCanvas>;

const makeDocument = (canvas: FakeCanvas) => ({
  createElement: vi.fn(() => canvas),
  body: { appendChild: vi.fn() },
});

const makeWorker = () => ({ postMessage: vi.fn() });

/** Narrow fakes to the DOM types the options ask for. */
const asCanvas = (canvas: FakeCanvas): HTMLCanvasElement => canvas as unknown as HTMLCanvasElement;
const asWorker = (worker: ReturnType<typeof makeWorker>): Worker => worker as unknown as Worker;

const lastObserver = (): FakeResizeObserver => {
  const observer = observers.at(-1);
  if (observer === undefined) throw new Error("no ResizeObserver constructed");
  return observer;
};

const setup = () => {
  const canvas = makeCanvas();
  const doc = makeDocument(canvas);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  const worker = makeWorker();
  return { canvas, doc, worker };
};

afterEach(() => {
  vi.unstubAllGlobals();
  observers.length = 0;
});

describe("createWorkerRenderer", () => {
  it("creates a canvas at the given size and appends it to document.body", () => {
    const { canvas, doc, worker } = setup();

    const handle = createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });

    expect(doc.createElement).toHaveBeenCalledWith("canvas");
    expect(doc.body.appendChild).toHaveBeenCalledWith(canvas);
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(360);
    expect(handle.canvas).toBe(canvas);
    expect(handle.worker).toBe(worker);
  });

  it("appends a created canvas to the given container instead of document.body", () => {
    const { canvas, doc, worker } = setup();
    const container = { appendChild: vi.fn() };

    createWorkerRenderer({
      worker: asWorker(worker),
      width: 640,
      height: 360,
      container: container as unknown as HTMLElement,
    });

    expect(container.appendChild).toHaveBeenCalledWith(canvas);
    expect(doc.body.appendChild).not.toHaveBeenCalled();
  });

  it("reuses a given canvas without creating or appending one", () => {
    const { doc, worker } = setup();
    const own = makeCanvas();

    const handle = createWorkerRenderer({
      worker: asWorker(worker),
      width: 320,
      height: 240,
      canvas: asCanvas(own),
    });

    expect(doc.createElement).not.toHaveBeenCalled();
    expect(doc.body.appendChild).not.toHaveBeenCalled();
    expect(handle.canvas).toBe(own);
    expect(own.width).toBe(320);
    expect(own.height).toBe(240);
  });

  it("hands the OffscreenCanvas to the worker in an init message with a transfer list", () => {
    const { canvas, worker } = setup();

    createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });

    expect(canvas.transferControlToOffscreen).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: "init", canvas: canvas.offscreen }, [
      canvas.offscreen,
    ]);
  });

  it("observes the canvas for resizes", () => {
    const { canvas, worker } = setup();

    createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });

    expect(lastObserver().observe).toHaveBeenCalledWith(canvas);
  });

  it("does not send resize when the rounded size is unchanged", () => {
    const { worker } = setup();
    createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });
    worker.postMessage.mockClear();

    lastObserver().fire(640.4, 359.6);

    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it("sends one rounded resize when only the width changes", () => {
    const { worker } = setup();
    createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });
    worker.postMessage.mockClear();

    lastObserver().fire(800.6, 360);

    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: "resize", width: 801, height: 360 });
  });

  it("sends resize when only the height changes", () => {
    const { worker } = setup();
    createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });
    worker.postMessage.mockClear();

    lastObserver().fire(640, 480);

    expect(worker.postMessage).toHaveBeenCalledWith({ type: "resize", width: 640, height: 480 });
  });

  it("compares against the last sent size, not the initial one", () => {
    const { worker } = setup();
    createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });
    worker.postMessage.mockClear();

    lastObserver().fire(800, 600);
    lastObserver().fire(800, 600);
    lastObserver().fire(640, 360);

    expect(worker.postMessage.mock.calls).toEqual([
      [{ type: "resize", width: 800, height: 600 }],
      [{ type: "resize", width: 640, height: 360 }],
    ]);
  });

  it("disconnects the ResizeObserver on dispose", () => {
    const { worker } = setup();
    const handle = createWorkerRenderer({ worker: asWorker(worker), width: 640, height: 360 });

    handle.dispose();

    expect(lastObserver().disconnect).toHaveBeenCalledTimes(1);
  });
});
