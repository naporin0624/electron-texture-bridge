import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { WebContents } from "electron";

// The entry-point export check imports ../index, which loads Electron and
// the native addon; stub them like frame-source-sender.test.ts does.
vi.mock("electron", () => ({ sharedTexture: {} }));
vi.mock("@napolab/texture-bridge-core", () => ({
  TextureReceiver: class {},
  closeNativeHandle: vi.fn(),
  listSenders: vi.fn(() => []),
}));

import { createFrameSourceRouter } from "../frame-source/router";
import type { FrameSourcePlugin, FrameSourcePluginItem } from "../frame-source/types";
import {
  FrameSourcePrefixConflictError,
  FrameSourceRouterDisposedError,
  UnknownFrameSourceError,
} from "../errors";
import type { FrameForward } from "../types";

const targetStub: unknown = {};
const target = targetStub as WebContents;

const inertForward = (): FrameForward => ({ dispose: vi.fn(), active: true });

/** The value `fn` throws, or `undefined` when it returns. */
const captureThrow = (fn: () => void): unknown => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
};

type FakePlugin = FrameSourcePlugin & {
  readonly connect: Mock<FrameSourcePlugin["connect"]>;
  readonly dispose: Mock<() => void>;
};

const fakePlugin = (prefix: string, items: readonly FrameSourcePluginItem[] = []): FakePlugin => ({
  prefix,
  group: prefix.replace(/:$/, ""),
  list: () => items,
  connect: vi.fn<FrameSourcePlugin["connect"]>(() => inertForward()),
  dispose: vi.fn<() => void>(),
});

describe("createFrameSourceRouter", () => {
  it("throws FrameSourcePrefixConflictError for a duplicate prefix", () => {
    expect(() => createFrameSourceRouter([fakePlugin("a:"), fakePlugin("a:")])).toThrow(
      FrameSourcePrefixConflictError,
    );
  });

  it("throws FrameSourcePrefixConflictError for an empty prefix", () => {
    expect(() => createFrameSourceRouter([fakePlugin("")])).toThrow(FrameSourcePrefixConflictError);
  });

  it("routes to the longest matching prefix regardless of registration order", () => {
    const broad = fakePlugin("a:");
    const specific = fakePlugin("a:b:");
    const router = createFrameSourceRouter([broad, specific]);

    router.connect("a:b:x", target);
    expect(specific.connect).toHaveBeenCalledWith("x", target, {});
    expect(broad.connect).not.toHaveBeenCalled();

    router.connect("a:y", target);
    expect(broad.connect).toHaveBeenCalledWith("y", target, {});
  });

  it("passes connect options through to the plugin and returns its forward", () => {
    const plugin = fakePlugin("local:");
    const forward = inertForward();
    plugin.connect.mockReturnValueOnce(forward);
    const router = createFrameSourceRouter([plugin]);
    const onStatus = vi.fn();

    const result = router.connect("local:deck", target, { extraArgs: [2], onStatus });

    expect(result).toBe(forward);
    expect(plugin.connect).toHaveBeenCalledWith("deck", target, { extraArgs: [2], onStatus });
  });

  it("throws UnknownFrameSourceError when no prefix matches", () => {
    const router = createFrameSourceRouter([fakePlugin("local:")]);
    expect(() => router.connect("nope:x", target)).toThrow(UnknownFrameSourceError);
  });

  it("builds refs from prefix + id, in registration order", () => {
    const router = createFrameSourceRouter([
      fakePlugin("local:", [{ id: "deck", label: "Deck" }]),
      fakePlugin("sender:", [{ id: "Resolume", label: "Resolume (Arena)" }]),
    ]);
    expect(router.list()).toEqual([
      { ref: "local:deck", label: "Deck", group: "local" },
      { ref: "sender:Resolume", label: "Resolume (Arena)", group: "sender" },
    ]);
  });

  it("keeps the other plugins' entries when one list() throws, and reports it", () => {
    const failure = new Error("listSenders failed");
    const broken: FrameSourcePlugin = {
      ...fakePlugin("sender:"),
      list: () => {
        throw failure;
      },
    };
    const onListError = vi.fn();
    const router = createFrameSourceRouter(
      [broken, fakePlugin("local:", [{ id: "deck", label: "Deck" }])],
      { onListError },
    );

    expect(router.list()).toEqual([{ ref: "local:deck", label: "Deck", group: "local" }]);
    expect(onListError).toHaveBeenCalledWith(failure, broken);
  });

  it("disposes plugins in reverse registration order, once", () => {
    const order: string[] = [];
    const first = fakePlugin("a:");
    const second = fakePlugin("b:");
    first.dispose.mockImplementation(() => order.push("a"));
    second.dispose.mockImplementation(() => order.push("b"));
    const router = createFrameSourceRouter([first, second]);

    router.dispose();
    router.dispose();

    expect(order).toEqual(["b", "a"]);
  });

  it("disposes every plugin even when some throw, then rethrows the first error", () => {
    const order: string[] = [];
    const first = fakePlugin("a:");
    const second = fakePlugin("b:");
    const third = fakePlugin("c:");
    const thirdFailure = new Error("c failed");
    const firstFailure = new Error("a failed");
    first.dispose.mockImplementation(() => {
      order.push("a");
      throw firstFailure;
    });
    second.dispose.mockImplementation(() => order.push("b"));
    third.dispose.mockImplementation(() => {
      order.push("c");
      throw thirdFailure;
    });
    const router = createFrameSourceRouter([first, second, third]);

    const thrown = captureThrow(() => router.dispose());

    expect(order).toEqual(["c", "b", "a"]);
    expect(thrown).toBe(thirdFailure);
  });

  it("does not dispose again or rethrow on a second dispose after a throw", () => {
    const plugin = fakePlugin("a:");
    plugin.dispose.mockImplementation(() => {
      throw new Error("a failed");
    });
    const router = createFrameSourceRouter([plugin]);

    expect(() => router.dispose()).toThrow("a failed");
    expect(() => router.dispose()).not.toThrow();
    expect(plugin.dispose).toHaveBeenCalledOnce();
  });

  it("throws FrameSourceRouterDisposedError on connect after dispose, without routing", () => {
    const plugin = fakePlugin("a:");
    const router = createFrameSourceRouter([plugin]);
    router.dispose();

    expect(() => router.connect("a:x", target)).toThrow(new FrameSourceRouterDisposedError("a:x"));
    expect(() => router.connect("nope:x", target)).toThrow(FrameSourceRouterDisposedError);
    expect(plugin.connect).not.toHaveBeenCalled();
  });

  it("exports FrameSourceRouterDisposedError from the package entry point", async () => {
    const entry = await import("../index");
    expect(entry.FrameSourceRouterDisposedError).toBe(FrameSourceRouterDisposedError);
  });

  it("does not require plugins to implement dispose", () => {
    const { dispose: _dispose, ...withoutDispose } = fakePlugin("a:");
    const router = createFrameSourceRouter([withoutDispose]);
    expect(() => router.dispose()).not.toThrow();
  });
});
