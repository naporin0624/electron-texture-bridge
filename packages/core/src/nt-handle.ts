import { NtHandleRangeError } from "./errors";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Convert an NT handle (read as a signed 64-bit integer) to the `number` the
 * native `TextureSender.send()` takes. Throws {@link NtHandleRangeError}
 * instead of silently rounding a value outside the safe integer range.
 */
export const ntHandleToNumber = (value: bigint): number => {
  if (value > MAX_SAFE || value < MIN_SAFE) throw new NtHandleRangeError(value);
  return parseInt(`${value}`, 10);
};
