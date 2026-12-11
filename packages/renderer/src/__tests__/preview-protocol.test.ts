import { describe, expect, it } from "vitest";
import { isPreviewFrameMessage, PREVIEW_FRAME_CHANNEL } from "../client/preview-protocol";

/** RGBA bytes for `width * height`, so only the checked field is wrong. */
const rgba = (width: number, height: number): Uint8Array =>
  new Uint8Array(Math.max(0, width * height * 4));

describe("PREVIEW_FRAME_CHANNEL", () => {
  // The main process sends on this channel and the preload listens on it, so
  // the literal is part of the wire contract.
  it("is the agreed IPC channel name", () => {
    expect(PREVIEW_FRAME_CHANNEL).toBe("texture-bridge:preview-frame");
  });
});

describe("isPreviewFrameMessage", () => {
  it("accepts a well-formed message", () => {
    expect(isPreviewFrameMessage({ width: 2, height: 3, data: rgba(2, 3) })).toBe(true);
  });

  it.each([
    ["null", null],
    ["a number", 42],
    ["a string", "frame"],
  ])("rejects %s", (_label, value) => {
    expect(isPreviewFrameMessage(value)).toBe(false);
  });

  it.each([
    ["width", { height: 1, data: rgba(1, 1) }],
    ["height", { width: 1, data: rgba(1, 1) }],
    ["data", { width: 1, height: 1 }],
  ])("rejects a message without %s", (_label, value) => {
    expect(isPreviewFrameMessage(value)).toBe(false);
  });

  it.each([
    ["string width", { width: "1", height: 1, data: rgba(1, 1) }],
    ["string height", { width: 1, height: "1", data: rgba(1, 1) }],
  ])("rejects a %s", (_label, value) => {
    expect(isPreviewFrameMessage(value)).toBe(false);
  });

  // Each case has a byte length that matches width * height * 4, so only
  // the dimension check can reject it. The cases are asymmetric so each
  // half of the check is tested on its own.
  it.each([
    ["non-integer width", 1.5, 2],
    ["non-integer height", 2, 1.5],
    ["zero width", 0, 5],
    ["zero height", 5, 0],
    ["zero width and height", 0, 0],
    ["negative width and height", -1, -1],
  ])("rejects a %s even when the byte length matches", (_label, width, height) => {
    expect(isPreviewFrameMessage({ width, height, data: rgba(width, height) })).toBe(false);
  });

  it("rejects data that is not a Uint8Array", () => {
    expect(isPreviewFrameMessage({ width: 1, height: 1, data: [0, 0, 0, 0] })).toBe(false);
  });

  it("rejects data whose byte length does not match width * height * 4", () => {
    expect(isPreviewFrameMessage({ width: 2, height: 2, data: rgba(1, 1) })).toBe(false);
  });
});
