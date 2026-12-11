/**
 * Stand-in for the `electron` module in the bench project (see the root
 * `vitest.config.ts`). Head and base modules resolve `electron` to this one
 * file, so both sides share these counters and pay the same fake cost.
 *
 * Plain counters instead of `vi.fn`: a spy keeps every call and its growing
 * array would show up as GC noise in the numbers.
 */

/** Calls into the fake `sharedTexture`, read by a bench's `setup` to check the fixture does real work. */
export const sharedTextureCalls = { imports: 0, releases: 0, sends: 0 };

/** Runs after each imported texture's `release()`; a bench waits on it to know a frame settled. */
export const releaseHooks = { onRelease: (): void => {} };

const releaseImported = (): void => {
  sharedTextureCalls.releases += 1;
  releaseHooks.onRelease();
};

export const sharedTexture = {
  importSharedTexture: (_options: unknown) => {
    sharedTextureCalls.imports += 1;
    return { release: releaseImported };
  },
  sendSharedTexture: async (_options: unknown, ..._args: readonly unknown[]): Promise<void> => {
    sharedTextureCalls.sends += 1;
  },
};

export const app = { isReady: (): boolean => true };

export const screen = { getPrimaryDisplay: () => ({ scaleFactor: 1 }) };

export const ipcMain = { on: (): void => {}, removeListener: (): void => {} };

/** Never constructed by the benches; exported so modules that import it load. */
export class BrowserWindow {
  isDestroyed(): boolean {
    return false;
  }
}
