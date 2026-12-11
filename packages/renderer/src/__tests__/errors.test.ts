import { describe, expect, it } from "vitest";
import {
  FrameReceiveError,
  FrameSourceNotFoundError,
  FrameSourcePrefixConflictError,
  FrameSourceDisposedError,
  FrameSourceRouterDisposedError,
  ReceiverStoppedError,
  SharedTextureReceiverAlreadyBoundError,
  SharedTextureReceiverDisposedError,
  TextureDeliveryError,
  TextureImportError,
  UnknownFrameSourceError,
  UnsupportedPixelFormatError,
} from "../errors";

describe("renderer error classes", () => {
  it("carry stable name discriminators", () => {
    expect(new FrameReceiveError("x").name).toBe("FrameReceiveError");
    expect(new TextureImportError("x").name).toBe("TextureImportError");
    expect(new TextureDeliveryError("x").name).toBe("TextureDeliveryError");
    expect(new UnsupportedPixelFormatError("nv12", ["bgra"]).name).toBe(
      "UnsupportedPixelFormatError",
    );
    expect(new ReceiverStoppedError(10).name).toBe("ReceiverStoppedError");
  });

  it("are Error instances discriminable via instanceof", () => {
    const error: Error = new TextureImportError("boom");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(TextureImportError);
    expect(error instanceof TextureDeliveryError).toBe(false);
  });

  it("preserve the wrapped message and cause", () => {
    const cause = new Error("import failed badly");
    const wrapped = new TextureImportError(cause.message, { cause });
    expect(wrapped.message).toBe("import failed badly");
    expect(wrapped.cause).toBe(cause);
  });

  it("UnsupportedPixelFormatError formats the public message shape", () => {
    const error = new UnsupportedPixelFormatError("nv12", ["bgra", "rgba", "rgbaf16"]);
    expect(error.message).toBe(
      'shared texture frame has unsupported pixelFormat "nv12" (expected one of bgra, rgba, rgbaf16)',
    );
  });

  it("ReceiverStoppedError formats the circuit-breaker message shape", () => {
    expect(new ReceiverStoppedError(10).message).toBe(
      "shared texture receiver stopped after 10 consecutive errors",
    );
  });

  it("SharedTextureReceiverAlreadyBoundError tells the caller to dispose() first", () => {
    const error = new SharedTextureReceiverAlreadyBoundError();
    expect(error.name).toBe("SharedTextureReceiverAlreadyBoundError");
    expect(error.message).toBe(
      "shared texture receiver is already bound to this target; dispose() the existing binding before binding again",
    );
  });

  it("SharedTextureReceiverDisposedError says consume() is no longer available", () => {
    const error = new SharedTextureReceiverDisposedError();
    expect(error.name).toBe("SharedTextureReceiverDisposedError");
    expect(error.message).toBe(
      "shared texture receiver binding has been disposed; consume() is no longer available",
    );
  });

  it("UnknownFrameSourceError names the ref no plugin matched", () => {
    const error = new UnknownFrameSourceError("nope:x");
    expect(error.name).toBe("UnknownFrameSourceError");
    expect(error.ref).toBe("nope:x");
    expect(error.message).toBe('no frame source plugin matches "nope:x"');
  });

  it("FrameSourceNotFoundError names the ref the plugin does not know", () => {
    const error = new FrameSourceNotFoundError("local:missing");
    expect(error.name).toBe("FrameSourceNotFoundError");
    expect(error.ref).toBe("local:missing");
    expect(error.message).toBe('frame source "local:missing" was not found');
  });

  it("FrameSourceRouterDisposedError names the ref connected after dispose", () => {
    const error = new FrameSourceRouterDisposedError("sender:Resolume");
    expect(error.name).toBe("FrameSourceRouterDisposedError");
    expect(error.ref).toBe("sender:Resolume");
    expect(error.message).toBe(
      'frame source router has been disposed; cannot connect "sender:Resolume"',
    );
  });

  it("FrameSourceDisposedError names the ref connected after the plugin's dispose", () => {
    const error = new FrameSourceDisposedError("sender:Resolume");
    expect(error.name).toBe("FrameSourceDisposedError");
    expect(error.ref).toBe("sender:Resolume");
    expect(error.message).toBe(
      'frame source plugin has been disposed; cannot connect "sender:Resolume"',
    );
  });

  it("FrameSourcePrefixConflictError distinguishes empty and duplicate prefixes", () => {
    const duplicate = new FrameSourcePrefixConflictError("local:");
    expect(duplicate.name).toBe("FrameSourcePrefixConflictError");
    expect(duplicate.prefix).toBe("local:");
    expect(duplicate.message).toBe('frame source prefix "local:" is registered more than once');
    expect(new FrameSourcePrefixConflictError("").message).toBe(
      "frame source prefix must not be empty",
    );
  });
});
