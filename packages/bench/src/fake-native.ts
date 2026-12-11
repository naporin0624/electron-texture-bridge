/**
 * Stand-in for the native addon `@napolab/texture-bridge` in the bench project
 * (see the root `vitest.config.ts`). The real addon needs Syphon / Spout and a
 * GPU; these classes only count calls so the JavaScript around them can be timed.
 */

/** Calls into the fake addon, read by a bench's `setup` to check the fixture does real work. */
export const nativeCalls = { sends: 0, closedHandles: 0 };

type PushCallback = (frame: unknown) => void;

/** The callback the newest receiver subscribed with `onSharedTexture`; a bench pushes frames through it. */
export const pushSlot: { callback: PushCallback | null } = { callback: null };

export class TextureSender {
  send(_handle: number, _width: number, _height: number): void {
    nativeCalls.sends += 1;
  }

  sendSurface(_surface: Buffer, _width: number, _height: number): void {
    nativeCalls.sends += 1;
  }

  setPreview(): void {}

  pollPreview(): void {}

  stop(): void {}
}

export class TextureReceiver {
  receiveSharedTexture(): null {
    return null;
  }

  onSharedTexture(callback: PushCallback | null): void {
    pushSlot.callback = callback;
  }

  setFlipY(_flip: boolean): void {}

  stop(): void {}
}

export const closeNativeHandle = (_handle: Buffer): void => {
  nativeCalls.closedHandles += 1;
};

export const getPlatform = (): string => process.platform;

export const listSenders = (): readonly unknown[] => [];
