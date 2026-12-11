import { test } from "vitest";
import { abBench } from "@napolab/texture-bridge-bench/ab-bench";

import * as head from "./multi-dispatcher";

type DispatcherModule = typeof head;

type FrameArgs = readonly [frame: { readonly slot: number }, ...extraArgs: unknown[]];

type Dispatch = (...args: FrameArgs) => Promise<void>;

// One second of a 60 fps source.
const FRAMES_PER_RUN = 60;
// As many consumers as the example multiviewer has slots (SLOT_COUNT in packages/example/src/preload/multiviewer.ts).
const CONSUMERS = 4;

const calls = { consumed: 0 };

const consume = async (): Promise<void> => {
  calls.consumed += 1;
};

// The combine `shared-texture-consumer.ts` gives its pool: wait for every consumer.
const waitForAll = async (results: readonly Promise<void>[]): Promise<void> => {
  await Promise.all(results);
};

const createPool = (mod: DispatcherModule): Dispatch => {
  const dispatcher = mod.createMultiDispatcher<FrameArgs, Promise<void>>({ combine: waitForAll });
  for (const _ of Array.from({ length: CONSUMERS })) {
    dispatcher.register(consume);
  }
  return dispatcher.handler;
};

const assertReachesAll = (dispatch: Dispatch): void => {
  const before = calls.consumed;
  void dispatch({ slot: 0 }, 0);
  if (calls.consumed !== before + CONSUMERS)
    throw new Error(`a frame did not reach all ${CONSUMERS} consumers`);
};

const runFrames = async (dispatch: Dispatch, frames: readonly FrameArgs[]): Promise<void> => {
  for (const args of frames) {
    await dispatch(...args);
  }
};

test("multi-dispatcher/handler frame to 4 consumers", async ({ bench }) => {
  const frames: readonly FrameArgs[] = Array.from(
    { length: FRAMES_PER_RUN },
    (_, i): FrameArgs => [{ slot: i % CONSUMERS }, i % CONSUMERS],
  );
  await abBench(bench, {
    name: "multi-dispatcher/handler 4 consumers",
    head,
    path: "packages/renderer/src/client/multi-dispatcher.ts",
    setup: (mod) => {
      const dispatch = createPool(mod);
      assertReachesAll(dispatch);
      return async () => runFrames(dispatch, frames);
    },
  });
});
