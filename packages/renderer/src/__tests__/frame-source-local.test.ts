import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { createLocalFrameSource } from "../frame-source/local";
import { FrameSourceNotFoundError } from "../errors";
import type { FrameForward, TextureBridge } from "../types";

const targetStub: unknown = {};
const target = targetStub as WebContents;

type FakeBridge = {
  readonly bridge: TextureBridge;
  readonly forwardFrames: ReturnType<typeof vi.fn<TextureBridge["forwardFrames"]>>;
  readonly forward: FrameForward;
};

const fakeBridge = (): FakeBridge => {
  const forward: FrameForward = { dispose: vi.fn(), active: true };
  const forwardFrames = vi.fn<TextureBridge["forwardFrames"]>(() => forward);
  const stub: unknown = { forwardFrames };
  return { bridge: stub as TextureBridge, forwardFrames, forward };
};

describe("createLocalFrameSource", () => {
  it("declares the local: prefix and group", () => {
    const plugin = createLocalFrameSource(new Map());
    expect(plugin.prefix).toBe("local:");
    expect(plugin.group).toBe("local");
  });

  it("lists every bridge by id and label", () => {
    const plugin = createLocalFrameSource(
      new Map([
        ["a", { label: "Deck A", bridge: fakeBridge().bridge }],
        ["b", { label: "Deck B", bridge: fakeBridge().bridge }],
      ]),
    );
    expect(plugin.list()).toEqual([
      { id: "a", label: "Deck A" },
      { id: "b", label: "Deck B" },
    ]);
  });

  it("forwards frames with extraArgs and onStatus, returning the bridge's forward", () => {
    const fake = fakeBridge();
    const plugin = createLocalFrameSource(new Map([["a", { label: "A", bridge: fake.bridge }]]));
    const onStatus = vi.fn();
    const onFps = vi.fn();

    const forward = plugin.connect("a", target, { extraArgs: [1], onStatus, onFps, flipY: true });

    expect(forward).toBe(fake.forward);
    expect(fake.forwardFrames).toHaveBeenCalledWith(target, { extraArgs: [1], onStatus });
  });

  it("throws FrameSourceNotFoundError for an unknown id", () => {
    const plugin = createLocalFrameSource(new Map());
    expect(() => plugin.connect("missing", target, {})).toThrow(FrameSourceNotFoundError);
    expect(() => plugin.connect("missing", target, {})).toThrow('"local:missing"');
  });

  it("sees bridges added to the map after creation", () => {
    const bridges = new Map<string, { label: string; bridge: TextureBridge }>();
    const plugin = createLocalFrameSource(bridges);
    const fake = fakeBridge();
    bridges.set("late", { label: "Late", bridge: fake.bridge });

    expect(plugin.list()).toEqual([{ id: "late", label: "Late" }]);
    plugin.connect("late", target, {});
    expect(fake.forwardFrames).toHaveBeenCalledOnce();
  });
});
