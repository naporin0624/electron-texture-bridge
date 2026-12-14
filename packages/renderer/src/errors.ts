/**
 * Error classes for the renderer package's error channel (see
 * .claude/skills/modeling-errors-as-classes). `name` is a stable wire/log
 * discriminator; in-process discrimination uses `instanceof`. Errors that
 * wrap a caught value MUST preserve the original message
 * (`new XError(toError(cause).message, { cause })`) — the public error
 * events are asserted by message in the test suite.
 */

/** The native receiver's `receiveSharedTexture()` threw. */
export class FrameReceiveError extends Error {
  override name = "FrameReceiveError";
}

/** Electron's `importSharedTexture` threw (the native handle is still closed by the bridge). */
export class TextureImportError extends Error {
  override name = "TextureImportError";
}

/** Electron's `sendSharedTexture` rejected. */
export class TextureDeliveryError extends Error {
  override name = "TextureDeliveryError";
}

/**
 * The preview window's page could not load (`loadFile` rejected or threw, or
 * `did-fail-load` for its main frame). The cause is the original failure.
 */
export class PreviewLoadError extends Error {
  override name = "PreviewLoadError";
}

/** A frame arrived with a pixel format Electron cannot import. */
export class UnsupportedPixelFormatError extends Error {
  override name = "UnsupportedPixelFormatError";
  constructor(pixelFormat: string, expected: readonly string[]) {
    super(
      `shared texture frame has unsupported pixelFormat "${pixelFormat}" (expected one of ${expected.join(", ")})`,
    );
  }
}

/** Circuit breaker: too many consecutive tick errors; the receiver stopped itself. */
export class ReceiverStoppedError extends Error {
  override name = "ReceiverStoppedError";
  constructor(limit: number) {
    super(`shared texture receiver stopped after ${limit} consecutive errors`);
  }
}

/** `bindSharedTextureReceiver` was called on a target that already has a live binding in the same registry. */
export class SharedTextureReceiverAlreadyBoundError extends Error {
  override name = "SharedTextureReceiverAlreadyBoundError";
  constructor() {
    super(
      "shared texture receiver is already bound to this target; dispose() the existing binding before binding again",
    );
  }
}

/** `consume()` was called on a `BoundSharedTextureReceiver` after its `dispose()`. */
export class SharedTextureReceiverDisposedError extends Error {
  override name = "SharedTextureReceiverDisposedError";
  constructor() {
    super("shared texture receiver binding has been disposed; consume() is no longer available");
  }
}

/** `FrameSourceRouter.connect` got a ref that no registered plugin's prefix matches. */
export class UnknownFrameSourceError extends Error {
  override name = "UnknownFrameSourceError";
  readonly ref: string;
  constructor(ref: string) {
    super(`no frame source plugin matches "${ref}"`);
    this.ref = ref;
  }
}

/** A frame source plugin matched the ref's prefix but does not know its id. */
export class FrameSourceNotFoundError extends Error {
  override name = "FrameSourceNotFoundError";
  readonly ref: string;
  constructor(ref: string) {
    super(`frame source "${ref}" was not found`);
    this.ref = ref;
  }
}

/** `FrameSourceRouter.connect` was called after the router's `dispose()`. */
export class FrameSourceRouterDisposedError extends Error {
  override name = "FrameSourceRouterDisposedError";
  readonly ref: string;
  constructor(ref: string) {
    super(`frame source router has been disposed; cannot connect "${ref}"`);
    this.ref = ref;
  }
}

/** A sender frame source plugin was asked to `connect` after its `dispose()`. */
export class FrameSourceDisposedError extends Error {
  override name = "FrameSourceDisposedError";
  readonly ref: string;
  constructor(ref: string) {
    super(`frame source plugin has been disposed; cannot connect "${ref}"`);
    this.ref = ref;
  }
}

/** `createFrameSourceRouter` got an empty prefix, or two plugins with the same prefix. */
export class FrameSourcePrefixConflictError extends Error {
  override name = "FrameSourcePrefixConflictError";
  readonly prefix: string;
  constructor(prefix: string) {
    super(
      prefix === ""
        ? "frame source prefix must not be empty"
        : `frame source prefix "${prefix}" is registered more than once`,
    );
    this.prefix = prefix;
  }
}
