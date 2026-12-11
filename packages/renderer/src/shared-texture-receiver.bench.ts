import { EventEmitter } from "events";

import { test } from "vitest";
import { abBench } from "@napolab/texture-bridge-bench/ab-bench";
import { releaseHooks, sharedTextureCalls } from "@napolab/texture-bridge-bench/fake-electron";
import { pushSlot } from "@napolab/texture-bridge-bench/fake-native";

import * as head from "./shared-texture-receiver";

import type { SharedTextureFrame } from "@napolab/texture-bridge-core";
import type { WebContents } from "electron";

type ReceiverModule = typeof head;

type PushFrame = (frame: SharedTextureFrame) => void;

// One second of a 60 fps sender.
const FRAMES_PER_RUN = 60;
// The example multiviewer forwards one receiver to 4 slots (SLOT_COUNT in packages/example/src/preload/multiviewer.ts).
const FORWARDS = 4;

const makeTarget = (): WebContents => {
  const target = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isDestroyed: (): boolean => false,
  });
  const webContents: unknown = target;
  return webContents as WebContents;
};

// 1080p BGRA, the size the example's senders publish.
const makeFrame = (): SharedTextureFrame => ({
  width: 1920,
  height: 1080,
  pixelFormat: "bgra",
  ownerPid: 1,
  handle: Buffer.alloc(8),
});

const throwOnError = (error: Error): void => {
  throw new Error(
    `the receiver reported an error, so the bench would time the error path: ${error.message}`,
  );
};

const subscribedPush = (): PushFrame => {
  const callback = pushSlot.callback;
  if (callback === null) throw new Error("the receiver did not subscribe to pushed frames");
  return callback;
};

/** Pushes one frame and resolves once every forward finished sending it (its import is released last). */
const pushAndSettle = (push: PushFrame, frame: SharedTextureFrame): Promise<void> =>
  new Promise((resolve) => {
    releaseHooks.onRelease = resolve;
    push(frame);
  });

const runFrames = async (push: PushFrame, frames: readonly SharedTextureFrame[]): Promise<void> => {
  for (const frame of frames) {
    await pushAndSettle(push, frame);
  }
};

/** A started push-mode receiver with `FORWARDS` live targets, returning the push callback it subscribed. */
const startReceiver = (mod: ReceiverModule): PushFrame => {
  const receiver = mod.createSharedTextureReceiver({ senderName: "bench", mode: "push" });
  receiver.on("error", throwOnError);
  for (const _ of Array.from({ length: FORWARDS })) {
    receiver.forwardFrames(makeTarget());
  }
  receiver.start();
  return subscribedPush();
};

const assertFansOut = (push: PushFrame): void => {
  const before = { ...sharedTextureCalls };
  push(makeFrame());
  if (sharedTextureCalls.imports !== before.imports + 1)
    throw new Error("a pushed frame was not imported once");
  if (sharedTextureCalls.sends !== before.sends + FORWARDS)
    throw new Error(`a pushed frame did not reach all ${FORWARDS} forwards`);
};

test("shared-texture-receiver/push frame fan-out to 4 forwards", async ({ bench }) => {
  const frames = Array.from({ length: FRAMES_PER_RUN }, makeFrame);
  await abBench(bench, {
    name: "shared-texture-receiver/onSharedTexture fan-out 4 forwards",
    head,
    path: "packages/renderer/src/shared-texture-receiver.ts",
    setup: (mod) => {
      const push = startReceiver(mod);
      assertFansOut(push);
      return async () => runFrames(push, frames);
    },
  });
});
