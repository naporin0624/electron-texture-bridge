import { createRequire } from "node:module";

import { describe, expect, it, vi } from "vitest";

import type * as Native from "../index";

const require = createRequire(import.meta.url);

// The addon only builds on macOS and Windows. platform-smoke sets
// REQUIRE_NATIVE_ADDON so a missing build fails there instead of skipping.
const loadAddon = (): typeof Native | undefined => {
  try {
    return require("../index.js") as typeof Native;
  } catch (error) {
    if (process.env.REQUIRE_NATIVE_ADDON === "1") throw error;
    return undefined;
  }
};

const addon = loadAddon();

const STOPPED = "TextureSender has been stopped";

describe.skipIf(addon === undefined)("Symbol.dispose on the native classes", () => {
  it("a `using` declaration stops a TextureSender at the end of its scope", () => {
    if (addon === undefined) return;
    const sender = new addon.TextureSender("texture-bridge-dispose-test", 16, 16);
    {
      using _scoped = sender;
    }
    expect(() => sender.send(0, 16, 16)).toThrow(STOPPED);
  });

  it("TextureReceiver[Symbol.dispose] calls this.stop()", () => {
    if (addon === undefined) return;
    // A real receiver needs a matching Syphon server / Spout sender, so the
    // method is called on a stand-in `this`.
    const stop = vi.fn();
    addon.TextureReceiver.prototype[Symbol.dispose].call({ stop });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("disposing a stopped TextureSender again is a no-op", () => {
    if (addon === undefined) return;
    const sender = new addon.TextureSender("texture-bridge-dispose-test-2", 16, 16);
    sender.stop();
    expect(() => sender[Symbol.dispose]()).not.toThrow();
    expect(() => sender.send(0, 16, 16)).toThrow(STOPPED);
  });
});
