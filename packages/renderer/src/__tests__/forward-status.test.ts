import { describe, expect, it, vi } from "vitest";

import { unhookDestroyedListener } from "../forward-status";

const makeTarget = (destroyed: boolean) => ({
  isDestroyed: vi.fn(() => destroyed),
  removeListener: vi.fn(() => {
    if (destroyed) throw new Error("Object has been destroyed");
  }),
});

describe("unhookDestroyedListener", () => {
  it("removes the destroyed listener from a live target", () => {
    const target = makeTarget(false);
    const onDestroyed = (): void => {};

    unhookDestroyedListener({ target: target as unknown as Electron.WebContents, onDestroyed });

    expect(target.removeListener).toHaveBeenCalledTimes(1);
    expect(target.removeListener).toHaveBeenCalledWith("destroyed", onDestroyed);
  });

  it("skips removeListener on a destroyed target, which would throw", () => {
    const target = makeTarget(true);

    expect(() =>
      unhookDestroyedListener({
        target: target as unknown as Electron.WebContents,
        onDestroyed: () => {},
      }),
    ).not.toThrow();
    expect(target.removeListener).not.toHaveBeenCalled();
  });
});
