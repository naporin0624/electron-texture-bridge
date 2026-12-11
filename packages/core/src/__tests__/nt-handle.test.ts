import { describe, expect, it } from "vitest";
import { NtHandleRangeError } from "../errors";
import { ntHandleToNumber } from "../nt-handle";

const MAX = BigInt(Number.MAX_SAFE_INTEGER);
const MIN = BigInt(Number.MIN_SAFE_INTEGER);

describe("ntHandleToNumber", () => {
  it("converts a typical handle value exactly", () => {
    expect(ntHandleToNumber(0x1234n)).toBe(0x1234);
  });

  it("converts zero", () => {
    expect(ntHandleToNumber(0n)).toBe(0);
  });

  it("accepts the largest safe integer", () => {
    expect(ntHandleToNumber(MAX)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("accepts the smallest safe integer", () => {
    expect(ntHandleToNumber(MIN)).toBe(Number.MIN_SAFE_INTEGER);
  });

  it("rejects one above the largest safe integer instead of rounding it", () => {
    expect(() => ntHandleToNumber(MAX + 1n)).toThrow(NtHandleRangeError);
  });

  it("rejects one below the smallest safe integer instead of rounding it", () => {
    expect(() => ntHandleToNumber(MIN - 1n)).toThrow(NtHandleRangeError);
  });

  it("names the rejected value in the error", () => {
    const value = MAX + 2n;
    expect(() => ntHandleToNumber(value)).toThrow(
      expect.objectContaining({
        name: "NtHandleRangeError",
        value,
        message: `NT handle ${value} is outside the safe integer range`,
      }),
    );
  });
});
