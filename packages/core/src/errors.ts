/**
 * Error classes for the core package's error channel (see
 * .claude/skills/modeling-errors-as-classes). `name` is a stable wire/log
 * discriminator; in-process discrimination uses `instanceof`.
 */

/** The native sender's `send()` / `sendSurface()` threw. */
export class TextureSendError extends Error {
  override name = "TextureSendError";
}

/**
 * An NT handle read from Electron's paint event does not fit in a JS number
 * without losing precision, so it cannot be passed to the native `send()`.
 * Surfaces as the `cause` of the {@link TextureSendError} thrown by
 * `sendTextureFromPaintEvent`.
 */
export class NtHandleRangeError extends RangeError {
  override name = "NtHandleRangeError";
  readonly value: bigint;

  constructor(value: bigint) {
    super(`NT handle ${value} is outside the safe integer range`);
    this.value = value;
  }
}
