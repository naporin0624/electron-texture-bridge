import { EventEmitter } from "events";

import { describe, test } from "vitest";
import { abBench } from "@napolab/texture-bridge-bench/ab-bench";
import { releaseHooks, sharedTextureCalls } from "@napolab/texture-bridge-bench/fake-electron";
import { TextureSender, nativeCalls } from "@napolab/texture-bridge-bench/fake-native";

import * as head from "./bridge";

import type { PaintTexture } from "@napolab/texture-bridge-core";
import type { BrowserWindow, WebContents } from "electron";
import type { TextureBridgeDeps } from "./bridge";
import type { TextureBridge, TextureBridgeOptions } from "./types";

type BridgeModule = typeof head;

type Paint = { readonly texture: PaintTexture };

/** The offscreen window's paint event, which Electron emits once per rendered frame. */
type EmitPaint = (paint: Paint) => void;

// One second of paints at the 60 fps the offscreen window renders at.
const FRAMES_PER_RUN = 60;
// Ten seconds of paints: one paint without forwards is ~50 ns, and a call under 10 µs is noise.
const NATIVE_ONLY_FRAMES_PER_RUN = 600;
// The example multiviewer watches the bridge from 4 slots (SLOT_COUNT in packages/example/src/preload/multiviewer.ts).
const FORWARDS = 4;

// 1080p, the size the example bridge renders.
const OPTIONS: TextureBridgeOptions = {
  name: "bench",
  width: 1920,
  height: 1080,
  rendererUrl: "file:///bench.html",
};

const paintCalls = { released: 0 };

const releasePaint = (): void => {
  paintCalls.released += 1;
};

// Carries both handles so the native send runs on macOS (IOSurface) and Windows (NT handle) alike.
const makePaint = (): Paint => ({
  texture: {
    textureInfo: {
      pixelFormat: "bgra",
      codedSize: { width: OPTIONS.width, height: OPTIONS.height },
      visibleRect: { x: 0, y: 0, width: OPTIONS.width, height: OPTIONS.height },
      handle: { ioSurface: Buffer.alloc(8), ntHandle: Buffer.alloc(8) },
    },
    release: releasePaint,
  },
});

type NativeSender = ReturnType<TextureBridgeDeps["createSender"]>;

// The fake sender only implements what a paint calls; the native type also carries preview and lifecycle members.
const fakeSender = (): NativeSender => {
  const sender: unknown = new TextureSender();
  return sender as NativeSender;
};

const asWebContents = (value: unknown): WebContents => value as WebContents;

const makeTarget = (): WebContents =>
  asWebContents(
    Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: (): boolean => false }),
  );

/** An offscreen window whose `webContents` is a plain emitter, so a bench emits `paint` the way Electron does. */
const makeWindow = (webContents: EventEmitter): BrowserWindow => {
  const window: unknown = {
    webContents: Object.assign(webContents, { setFrameRate: (): void => {} }),
    loadURL: async (): Promise<void> => {},
    loadFile: async (): Promise<void> => {},
    // The factory sizes the window again right after creating it (#102).
    setSize: (): void => {},
    isDestroyed: (): boolean => false,
    destroy: (): void => {},
  };
  return window as BrowserWindow;
};

const throwOnError = (error: Error | { readonly reason: string }): void => {
  throw new Error(
    `the bridge dropped a paint, so the bench would time the error path: ${error instanceof Error ? error.message : error.reason}`,
  );
};

type Started = { readonly emitPaint: EmitPaint; readonly bridge: Promise<TextureBridge> };

/** Starts a bridge through the public factory; its paint listener is wired before the factory first awaits. */
const startBridge = (mod: BridgeModule): Started => {
  const webContents = new EventEmitter();
  const deps = {
    createWindow: () => makeWindow(webContents),
    createSender: fakeSender,
  };
  const bridge = mod.createTextureBridgeWith(deps)(OPTIONS);
  return { emitPaint: (paint) => webContents.emit("paint", paint), bridge };
};

const assertSendsNative = (emitPaint: EmitPaint): void => {
  const sent = nativeCalls.sends;
  const released = paintCalls.released;
  emitPaint(makePaint());
  if (nativeCalls.sends !== sent + 1) throw new Error("a paint did not reach the native sender");
  if (paintCalls.released !== released + 1) throw new Error("a paint texture was not released");
};

const assertForwards = (emitPaint: EmitPaint, forwards: number): void => {
  const forwarded = sharedTextureCalls.sends;
  emitPaint(makePaint());
  if (sharedTextureCalls.sends !== forwarded + forwards)
    throw new Error(`a paint did not reach all ${forwards} forwards`);
};

/** Waits for the bridge, then registers `forwards` monitor targets on it. */
const withForwards = async (
  { emitPaint, bridge }: Started,
  forwards: number,
): Promise<EmitPaint> => {
  const ready = await bridge;
  ready.on("error", throwOnError);
  ready.on("frameDropped", throwOnError);
  for (const _ of Array.from({ length: forwards })) {
    ready.forwardFrames(makeTarget());
  }
  assertForwards(emitPaint, forwards);
  return emitPaint;
};

const paintAll = (emitPaint: EmitPaint, paints: readonly Paint[]): void => {
  for (const paint of paints) {
    emitPaint(paint);
  }
};

/** Paints once and resolves when every forward released its import, i.e. finished sending. */
const paintAndSettle = (emitPaint: EmitPaint, paint: Paint, forwards: number): Promise<void> =>
  new Promise((resolve) => {
    const settled = sharedTextureCalls.releases + forwards;
    releaseHooks.onRelease = (): void => {
      if (sharedTextureCalls.releases >= settled) resolve();
    };
    emitPaint(paint);
  });

const paintAllAndSettle = async (
  ready: Promise<EmitPaint>,
  paints: readonly Paint[],
  forwards: number,
): Promise<void> => {
  const emitPaint = await ready;
  for (const paint of paints) {
    await paintAndSettle(emitPaint, paint, forwards);
  }
};

describe("bridge", () => {
  test("bridge/paint event to the native sender", async ({ bench }) => {
    const paints = Array.from({ length: NATIVE_ONLY_FRAMES_PER_RUN }, makePaint);
    await abBench(bench, {
      name: "bridge/paint handler native send",
      head,
      path: "packages/renderer/src/bridge.ts",
      setup: (mod) => {
        const { emitPaint } = startBridge(mod);
        assertSendsNative(emitPaint);
        return () => paintAll(emitPaint, paints);
      },
    });
  });

  test("bridge/paint event to the native sender and 4 forwards", async ({ bench }) => {
    const paints = Array.from({ length: FRAMES_PER_RUN }, makePaint);
    await abBench(bench, {
      name: "bridge/paint handler native send + 4 forwards",
      head,
      path: "packages/renderer/src/bridge.ts",
      setup: (mod) => {
        const started = startBridge(mod);
        assertSendsNative(started.emitPaint);
        const ready = withForwards(started, FORWARDS);
        // An `async` function: tinybench calls any other function once just to see whether it returns a promise.
        return async () => paintAllAndSettle(ready, paints, FORWARDS);
      },
    });
  });
});
