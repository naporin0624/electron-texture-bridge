import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.mock("@napolab/texture-bridge-core", () => ({
  listSenders: vi.fn().mockReturnValue([]),
}));

import { listSenders } from "@napolab/texture-bridge-core";
import type { SenderInfo } from "@napolab/texture-bridge-core";
const mockListSenders = vi.mocked(listSenders);

import { SenderDiscovery } from "../discovery";

/** Record every added / removed / updated emission, in order. */
type DiscoveryEvent = ["added" | "removed" | "updated", SenderInfo[]];

const recordEvents = (target: SenderDiscovery): DiscoveryEvent[] => {
  const events: DiscoveryEvent[] = [];
  for (const name of ["added", "removed", "updated"] as const) {
    target.on(name, (senders) => events.push([name, senders]));
  }
  return events;
};

describe("SenderDiscovery", () => {
  let discovery: SenderDiscovery;

  beforeEach(() => {
    vi.useFakeTimers();
    mockListSenders.mockReturnValue([]);
    discovery = new SenderDiscovery();
  });

  afterEach(() => {
    discovery.dispose();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("does not emit 'updated' when sender list is unchanged", () => {
    const handler = vi.fn();
    discovery.on("updated", handler);
    discovery.start(100);

    // First poll: empty → empty, no change
    vi.advanceTimersByTime(100);
    expect(handler).toHaveBeenCalledTimes(0);

    // Second poll: still empty, still no change
    vi.advanceTimersByTime(100);
    expect(handler).toHaveBeenCalledTimes(0);

    // Third poll: sender appears — this IS a change
    mockListSenders.mockReturnValue([{ name: "VJ", appName: "Resolume", uuid: "abc" }]);
    vi.advanceTimersByTime(100);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith([{ name: "VJ", appName: "Resolume", uuid: "abc" }]);
  });

  it("emits 'added' event when a new sender appears", () => {
    const handler = vi.fn();
    discovery.on("added", handler);
    discovery.start(100);

    // First poll: empty
    vi.advanceTimersByTime(100);

    // Second poll: new sender
    mockListSenders.mockReturnValue([{ name: "VJ", appName: "Resolume", uuid: "abc" }]);
    vi.advanceTimersByTime(100);

    expect(handler).toHaveBeenCalledWith([{ name: "VJ", appName: "Resolume", uuid: "abc" }]);
  });

  it("emits 'removed' event when a sender disappears", () => {
    const handler = vi.fn();
    discovery.on("removed", handler);

    // Start with one sender
    mockListSenders.mockReturnValue([{ name: "VJ", appName: "Resolume", uuid: "abc" }]);
    discovery.start(100);
    vi.advanceTimersByTime(100);

    // Sender disappears
    mockListSenders.mockReturnValue([]);
    vi.advanceTimersByTime(100);

    expect(handler).toHaveBeenCalledWith([{ name: "VJ", appName: "Resolume", uuid: "abc" }]);
  });

  it("getSenders returns the current list", () => {
    mockListSenders.mockReturnValue([{ name: "A" }]);
    discovery.start(100);
    vi.advanceTimersByTime(100);

    const senders = discovery.getSenders();
    expect(senders).toEqual([{ name: "A" }]);
  });

  it("stop() halts polling", () => {
    discovery.start(100);
    vi.advanceTimersByTime(100);
    expect(mockListSenders).toHaveBeenCalledTimes(1);

    discovery.stop();
    vi.advanceTimersByTime(300);
    expect(mockListSenders).toHaveBeenCalledTimes(1);
  });

  it("emits 'error' when listSenders throws", () => {
    const errorHandler = vi.fn();
    discovery.on("error", errorHandler);
    discovery.start(100);

    // listSenders throws on next poll
    mockListSenders.mockImplementation(() => {
      throw new Error("Native error");
    });
    vi.advanceTimersByTime(100);

    expect(errorHandler).toHaveBeenCalledTimes(1);
    expect(errorHandler.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(errorHandler.mock.calls[0][0].message).toBe("Native error");
  });

  it("continues polling after error in listSenders", () => {
    const errorHandler = vi.fn();
    const updatedHandler = vi.fn();
    discovery.on("error", errorHandler);
    discovery.on("updated", updatedHandler);
    discovery.start(100);

    // First tick: throws
    mockListSenders.mockImplementation(() => {
      throw new Error("Transient error");
    });
    vi.advanceTimersByTime(100);
    expect(errorHandler).toHaveBeenCalledTimes(1);

    // Second tick: recovers
    mockListSenders.mockReturnValue([{ name: "VJ" }]);
    vi.advanceTimersByTime(100);
    expect(updatedHandler).toHaveBeenCalledTimes(1);
  });

  it("dispose() cleans up and removes listeners", () => {
    const addedHandler = vi.fn();
    discovery.on("added", addedHandler);
    discovery.start(100);

    // First tick with a sender
    mockListSenders.mockReturnValue([{ name: "VJ" }]);
    vi.advanceTimersByTime(100);
    expect(addedHandler).toHaveBeenCalledTimes(1);

    discovery.dispose();
    mockListSenders.mockReturnValue([{ name: "VJ" }, { name: "VJ2" }]);
    vi.advanceTimersByTime(300);
    // Should have been called only once (before dispose)
    expect(addedHandler).toHaveBeenCalledTimes(1);
  });

  describe("diffing", () => {
    const A = { name: "A", appName: "App", uuid: "uuid-a" };
    const B = { name: "B", appName: "App", uuid: "uuid-b" };

    it("[A] -> [A, B] -> [B] emits only the real additions and removals", () => {
      const events = recordEvents(discovery);
      discovery.start(100);

      mockListSenders.mockReturnValue([A]);
      vi.advanceTimersByTime(100);
      mockListSenders.mockReturnValue([A, B]);
      vi.advanceTimersByTime(100);
      mockListSenders.mockReturnValue([B]);
      vi.advanceTimersByTime(100);

      expect(events).toEqual([
        ["added", [A]],
        ["updated", [A]],
        ["added", [B]],
        ["updated", [A, B]],
        ["removed", [A]],
        ["updated", [B]],
      ]);
    });

    it("a tick with no change emits nothing", () => {
      mockListSenders.mockReturnValue([A, B]);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      const events = recordEvents(discovery);
      vi.advanceTimersByTime(300);

      expect(events).toEqual([]);
    });

    it("the same UUID with a different name is the same sender", () => {
      mockListSenders.mockReturnValue([A]);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      const events = recordEvents(discovery);
      mockListSenders.mockReturnValue([{ ...A, name: "A renamed" }]);
      vi.advanceTimersByTime(100);

      expect(events).toEqual([]);
    });

    it("a different UUID with the same name is a different sender", () => {
      mockListSenders.mockReturnValue([A]);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      const events = recordEvents(discovery);
      const replacement = { ...A, uuid: "uuid-a2" };
      mockListSenders.mockReturnValue([replacement]);
      vi.advanceTimersByTime(100);

      expect(events).toEqual([
        ["added", [replacement]],
        ["removed", [A]],
        ["updated", [replacement]],
      ]);
    });

    it("without UUIDs, name + appName decide identity", () => {
      const plain = { name: "VJ", appName: "Resolume" };
      mockListSenders.mockReturnValue([plain]);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      const events = recordEvents(discovery);
      mockListSenders.mockReturnValue([{ name: "VJ", appName: "Resolume" }]);
      vi.advanceTimersByTime(100);
      expect(events).toEqual([]);

      const otherApp = { name: "VJ", appName: "MadMapper" };
      mockListSenders.mockReturnValue([otherApp]);
      vi.advanceTimersByTime(100);
      expect(events).toEqual([
        ["added", [otherApp]],
        ["removed", [plain]],
        ["updated", [otherApp]],
      ]);
    });

    it("without UUIDs, a new name in the same app is a different sender", () => {
      const first = { name: "VJ", appName: "Resolume" };
      mockListSenders.mockReturnValue([first]);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      const events = recordEvents(discovery);
      const renamed = { name: "VJ2", appName: "Resolume" };
      mockListSenders.mockReturnValue([renamed]);
      vi.advanceTimersByTime(100);

      expect(events).toEqual([
        ["added", [renamed]],
        ["removed", [first]],
        ["updated", [renamed]],
      ]);
    });

    it("a UUID on only one side falls back to name + appName", () => {
      const withoutUUID = { name: "A", appName: "App" };
      mockListSenders.mockReturnValue([withoutUUID]);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      const events = recordEvents(discovery);
      mockListSenders.mockReturnValue([A]);
      vi.advanceTimersByTime(100);

      expect(events).toEqual([]);
    });
  });

  describe("lifecycle", () => {
    it("start() twice keeps a single interval", () => {
      discovery.start(100);
      discovery.start(100);
      vi.advanceTimersByTime(100);

      expect(mockListSenders).toHaveBeenCalledTimes(1);
    });

    it("dispose() stops polling and removes every listener", () => {
      discovery.on("added", vi.fn());
      discovery.on("error", vi.fn());
      discovery.start(100);

      discovery.dispose();
      vi.advanceTimersByTime(300);

      expect(mockListSenders).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(discovery.listenerCount("added")).toBe(0);
      expect(discovery.listenerCount("error")).toBe(0);
      expect(discovery.isDisposed).toBe(true);
    });

    it("isDisposed stays false while idle, polling and stopped", () => {
      expect(discovery.isDisposed).toBe(false);
      discovery.start(100);
      vi.advanceTimersByTime(100);
      expect(discovery.isDisposed).toBe(false);
      discovery.stop();
      expect(discovery.isDisposed).toBe(false);
    });

    it("start() after dispose() does not poll", () => {
      discovery.dispose();
      discovery.start(100);
      vi.advanceTimersByTime(300);

      expect(mockListSenders).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("listeners added after dispose() are kept by a second dispose()", () => {
      discovery.dispose();
      const late = vi.fn();
      discovery.on("added", late);

      discovery.dispose();

      expect(discovery.listenerCount("added")).toBe(1);
    });
  });
});
