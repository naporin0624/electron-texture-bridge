import { EventEmitter } from "events";
import { TextureReceiver } from "@napolab/texture-bridge-core";
import type { ReceivedFrame } from "@napolab/texture-bridge-core";
import { ok, Result } from "neverthrow";
import { FpsCounter } from "./fps-counter";
import { reduceReceiver } from "./receiver-lifecycle";
import type { ReceiverEffect, ReceiverEvent, ReceiverPhase } from "./receiver-lifecycle";
import { toError } from "./to-error";

export interface TextureReceiverBridgeOptions {
  senderName: string;
  appName?: string;
  serverUuid?: string;
  /** Polling interval in ms. Defaults to 16 (~60 fps). */
  pollIntervalMs?: number;
}

export interface ReceiverBridgeEvents {
  frame: [frame: ReceivedFrame];
  fps: [fps: number];
  error: [error: Error];
  disposed: [];
}

export interface TextureReceiverBridge {
  on<K extends keyof ReceiverBridgeEvents>(
    event: K,
    listener: (...args: ReceiverBridgeEvents[K]) => void,
  ): this;
  off<K extends keyof ReceiverBridgeEvents>(
    event: K,
    listener: (...args: ReceiverBridgeEvents[K]) => void,
  ): this;
  once<K extends keyof ReceiverBridgeEvents>(
    event: K,
    listener: (...args: ReceiverBridgeEvents[K]) => void,
  ): this;

  start(): void;
  stop(): void;
  /** Tear down all resources. Terminal operation — the bridge cannot be reused afterward. */
  dispose(): void;
  /** Alias for dispose(), enabling `using receiver = createTextureReceiver(...)` */
  [Symbol.dispose](): void;
  readonly isDisposed: boolean;
}

type Timer = ReturnType<typeof setInterval>;
type NativeReceiver = InstanceType<typeof TextureReceiver>;

/** `receiveFrame` with its throw folded into a Result, bound once at module scope. */
const safeReceiveFrame = Result.fromThrowable(
  (receiver: NativeReceiver): ReceivedFrame | null => receiver.receiveFrame(),
  toError,
);

/** Hand one frame to the listeners and report fps. */
const deliverFrame = (
  emitter: EventEmitter,
  fpsCounter: FpsCounter,
  frame: ReceivedFrame,
): void => {
  emitter.emit("frame", frame);
  const fps = fpsCounter.tick();
  if (fps !== null) emitter.emit("fps", fps);
};

/** `deliverFrame` with a throwing `"frame"` / `"fps"` listener folded into a Result. */
const safeDeliverFrame = Result.fromThrowable(deliverFrame, toError);

const emitError = (emitter: EventEmitter, error: Error): void => {
  emitter.emit("error", error);
};

/** `emitError` with a throwing `"error"` listener folded into a Result. */
const safeEmitError = Result.fromThrowable(emitError, toError);

/**
 * Deliver one frame; a throwing `"frame"` / `"fps"` listener is reported on
 * `"error"` right here. Only a throw from that `"error"` listener comes back
 * as `err`, so the caller reports it once more — the two-level catch the
 * bridge always had.
 */
const deliverOrReport = (
  emitter: EventEmitter,
  fpsCounter: FpsCounter,
  frame: ReceivedFrame,
): Result<void, Error> =>
  safeDeliverFrame(emitter, fpsCounter, frame).orElse((error) => safeEmitError(emitter, error));

class TextureReceiverBridgeImpl extends EventEmitter implements TextureReceiverBridge {
  private readonly receiver: NativeReceiver;
  private readonly fpsCounter = new FpsCounter();
  private readonly pollIntervalMs: number;
  private phase: ReceiverPhase<Timer> = { phase: "idle" };

  constructor(receiver: NativeReceiver, pollIntervalMs: number) {
    super();
    this.receiver = receiver;
    this.pollIntervalMs = pollIntervalMs;
  }

  get isDisposed(): boolean {
    return this.phase.phase === "disposed";
  }

  start(): void {
    this.dispatch({ kind: "start" });
  }

  stop(): void {
    this.dispatch({ kind: "stop" });
  }

  dispose(): void {
    this.dispatch({ kind: "dispose" });
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** The only place that assigns the phase and runs effects. */
  private dispatch(event: ReceiverEvent<Timer>): void {
    const { next, effects } = reduceReceiver(this.phase, event);
    this.phase = next;
    for (const effect of effects) this.runEffect(effect);
  }

  private runEffect(effect: ReceiverEffect<Timer>): void {
    switch (effect.kind) {
      case "reset-fps":
        this.fpsCounter.reset();
        return;
      case "create-timer":
        this.dispatch({
          kind: "timer-started",
          timer: setInterval(() => this.dispatch({ kind: "tick" }), this.pollIntervalMs),
        });
        return;
      case "clear-timer":
        clearInterval(effect.timer);
        return;
      case "receive":
        this.receiveOnce();
        return;
      case "stop-receiver":
        this.receiver.stop();
        return;
      case "emit-disposed":
        this.emit("disposed");
        return;
      case "remove-listeners":
        this.removeAllListeners();
        return;
      // mutator-disable: exhaustive never default; ReceiverEffect is built only by the reducer in receiver-lifecycle.ts, never from public input, and TS rejects a missing case
      default: {
        const _exhaustive: never = effect;
        throw new Error(`unhandled receiver effect: ${JSON.stringify(_exhaustive)}`);
      }
      // mutator-enable
    }
  }

  /**
   * One poll: a missing frame is not an error; a throw from the receiver, or
   * from the `"error"` listener while reporting a listener throw, is emitted
   * as `"error"` here. A throw from that final emit escapes the timer tick.
   */
  private receiveOnce(): void {
    safeReceiveFrame(this.receiver)
      .andThen((frame) =>
        frame === null ? ok(undefined) : deliverOrReport(this, this.fpsCounter, frame),
      )
      .match(
        () => undefined,
        (error) => {
          this.emit("error", error);
        },
      );
  }
}

/**
 * Create an RGBA-readback receiver bridge for an external Syphon/Spout
 * sender. Use this only when the pixels must reach JS; display-only paths
 * belong on `createSharedTextureReceiver`.
 *
 * @throws when the native `TextureReceiver` cannot be constructed — most
 * commonly no sender is publishing under `senderName` yet. Construction is
 * the only throwing step: once the bridge exists, `start()` / `stop()` /
 * `dispose()` never throw, and every per-frame failure arrives on `"error"`.
 *
 * Note `pollIntervalMs` is passed to `setInterval` unvalidated here, unlike
 * `createSharedTextureReceiver`, which rejects non-positive values.
 */
export const createTextureReceiver = (
  options: TextureReceiverBridgeOptions,
): TextureReceiverBridge => {
  const { senderName, appName, serverUuid, pollIntervalMs = 16 } = options;
  const receiver = new TextureReceiver(senderName, appName, serverUuid);
  return new TextureReceiverBridgeImpl(receiver, pollIntervalMs);
};
