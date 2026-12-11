import { describe, expect, it } from "vitest";
import { reducePreview, reportedFailure, trackedWindow } from "../preview-manager-phase";
import type {
  PreviewEvent,
  PreviewFailure,
  PreviewPhase,
  PreviewStep,
} from "../preview-manager-phase";

type Win = { readonly webContents: { readonly id: number } };
type Listener = { readonly name: string };
type Frame = { readonly frame: number };

type Phase = PreviewPhase<Win, Listener>;
type Event = PreviewEvent<Win, Listener, Frame>;
type Step = PreviewStep<Win, Listener, Frame>;

const size = { width: 1920, height: 1080 };
const nextSize = { width: 1280, height: 720 };
const win = { webContents: { id: 1 } };
const otherWin = { webContents: { id: 2 } };
const listener = { name: "l1" };
const otherListener = { name: "l2" };
const frame = { frame: 7 };
const importError = new Error("import failed");
const sendError = new Error("send failed");
const laterImportError = new Error("import failed again");
const noFailure: PreviewFailure = { stage: "none" };
const importFailure: PreviewFailure = { stage: "import", error: importError };
const sendFailure: PreviewFailure = { stage: "send", error: sendError };

const closed: Phase = { kind: "closed", size };
const loading: Phase = { kind: "loading", win, listener, size, failure: noFailure };
const ready: Phase = { kind: "ready", win, listener, size, failure: noFailure };
const closing: Phase = { kind: "closing", listener, size };

const ev = {
  open: (alive: boolean): Event => ({ kind: "open", alive }),
  created: (): Event => ({ kind: "window-created", win: otherWin, listener: otherListener }),
  ready: (senderId: number, alive: boolean): Event => ({ kind: "preview-ready", senderId, alive }),
  send: (alive: boolean): Event => ({ kind: "send", frame, alive }),
  resize: (alive: boolean): Event => ({ kind: "update-size", size: nextSize, alive }),
  close: (alive: boolean): Event => ({ kind: "close", alive }),
  windowClosed: (w: Win, l: Listener): Event => ({ kind: "window-closed", win: w, listener: l }),
  dispose: (alive: boolean): Event => ({ kind: "dispose", alive }),
  sent: (w: Win): Event => ({ kind: "preview-sent", win: w }),
  failed: (w: Win, stage: "import" | "send", error: Error): Event => ({
    kind: "preview-failed",
    win: w,
    stage,
    error,
  }),
};
const readyAfterImportFailure: Phase = {
  kind: "ready",
  win,
  listener,
  size,
  failure: importFailure,
};

const stay = (phase: Phase): Step => ({ next: phase, effects: [] });

type Row = readonly [name: string, phase: Phase, event: Event, expected: Step];

const createdLoading: Phase = {
  kind: "loading",
  win: otherWin,
  listener: otherListener,
  size,
  failure: noFailure,
};

const rows: readonly Row[] = [
  // closed
  [
    "closed + open creates a window",
    closed,
    ev.open(false),
    { next: closed, effects: [{ kind: "create-window", size }] },
  ],
  ["closed + window-created loads", closed, ev.created(), stay(createdLoading)],
  ["closed + preview-ready is ignored", closed, ev.ready(1, false), stay(closed)],
  ["closed + send is dropped", closed, ev.send(false), stay(closed)],
  [
    "closed + update-size keeps the new size",
    closed,
    ev.resize(false),
    stay({ kind: "closed", size: nextSize }),
  ],
  ["closed + close is ignored", closed, ev.close(false), stay(closed)],
  [
    "closed + a late window-closed removes its listener",
    closed,
    ev.windowClosed(win, listener),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],
  ["closed + dispose is a no-op", closed, ev.dispose(false), stay(closed)],

  // loading
  ["loading + open while alive is a no-op", loading, ev.open(true), stay(loading)],
  [
    "loading + open after the user closed it creates a window",
    loading,
    ev.open(false),
    { next: loading, effects: [{ kind: "create-window", size }] },
  ],
  ["loading + window-created replaces the window", loading, ev.created(), stay(createdLoading)],
  [
    "loading + preview-ready from its window becomes ready",
    loading,
    ev.ready(1, true),
    stay(ready),
  ],
  [
    "loading + preview-ready from another window is ignored",
    loading,
    ev.ready(2, true),
    stay(loading),
  ],
  [
    "loading + preview-ready on a destroyed window is ignored",
    loading,
    ev.ready(1, false),
    stay(loading),
  ],
  ["loading + send is dropped", loading, ev.send(true), stay(loading)],
  [
    "loading + update-size reloads",
    loading,
    ev.resize(true),
    {
      next: { kind: "loading", win, listener, size: nextSize, failure: noFailure },
      effects: [{ kind: "load-page", win, size: nextSize }],
    },
  ],
  [
    "loading + update-size on a destroyed window only keeps the size",
    loading,
    ev.resize(false),
    stay({ kind: "loading", win, listener, size: nextSize, failure: noFailure }),
  ],
  [
    "loading + close closes the window",
    loading,
    ev.close(true),
    { next: closing, effects: [{ kind: "close-window", win }] },
  ],
  ["loading + close on a destroyed window is a no-op", loading, ev.close(false), stay(loading)],
  [
    "loading + its window-closed returns to closed",
    loading,
    ev.windowClosed(win, listener),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],
  [
    "loading + another window-closed keeps the phase",
    loading,
    ev.windowClosed(otherWin, otherListener),
    { next: loading, effects: [{ kind: "remove-listener", listener: otherListener }] },
  ],
  [
    "loading + dispose removes the listener and closes",
    loading,
    ev.dispose(true),
    {
      next: closed,
      effects: [
        { kind: "remove-listener", listener },
        { kind: "close-window", win },
      ],
    },
  ],
  [
    "loading + dispose on a destroyed window only removes the listener",
    loading,
    ev.dispose(false),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],

  // ready
  ["ready + open while alive is a no-op", ready, ev.open(true), stay(ready)],
  [
    "ready + open after the user closed it creates a window",
    ready,
    ev.open(false),
    { next: ready, effects: [{ kind: "create-window", size }] },
  ],
  ["ready + window-created replaces the window", ready, ev.created(), stay(createdLoading)],
  ["ready + a repeated preview-ready is a no-op", ready, ev.ready(1, true), stay(ready)],
  [
    "ready + send delivers the frame",
    ready,
    ev.send(true),
    { next: ready, effects: [{ kind: "send-frame", win, frame }] },
  ],
  ["ready + send on a destroyed window is dropped", ready, ev.send(false), stay(ready)],
  [
    "ready + update-size reloads and waits for the next ack (#280)",
    ready,
    ev.resize(true),
    {
      next: { kind: "loading", win, listener, size: nextSize, failure: noFailure },
      effects: [{ kind: "load-page", win, size: nextSize }],
    },
  ],
  [
    "ready + update-size on a destroyed window only keeps the size",
    ready,
    ev.resize(false),
    stay({ kind: "ready", win, listener, size: nextSize, failure: noFailure }),
  ],
  [
    "ready + close closes the window",
    ready,
    ev.close(true),
    { next: closing, effects: [{ kind: "close-window", win }] },
  ],
  ["ready + close on a destroyed window is a no-op", ready, ev.close(false), stay(ready)],
  [
    "ready + its window-closed returns to closed",
    ready,
    ev.windowClosed(win, listener),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],
  [
    "ready + another window-closed keeps the phase",
    ready,
    ev.windowClosed(otherWin, otherListener),
    { next: ready, effects: [{ kind: "remove-listener", listener: otherListener }] },
  ],
  [
    "ready + dispose removes the listener and closes",
    ready,
    ev.dispose(true),
    {
      next: closed,
      effects: [
        { kind: "remove-listener", listener },
        { kind: "close-window", win },
      ],
    },
  ],
  [
    "ready + dispose on a destroyed window only removes the listener",
    ready,
    ev.dispose(false),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],

  // closing
  [
    "closing + open creates a window",
    closing,
    ev.open(false),
    { next: closing, effects: [{ kind: "create-window", size }] },
  ],
  ["closing + window-created loads", closing, ev.created(), stay(createdLoading)],
  ["closing + preview-ready is ignored", closing, ev.ready(1, false), stay(closing)],
  ["closing + send is dropped", closing, ev.send(false), stay(closing)],
  [
    "closing + update-size keeps the new size",
    closing,
    ev.resize(false),
    stay({ kind: "closing", listener, size: nextSize }),
  ],
  ["closing + close is ignored", closing, ev.close(false), stay(closing)],
  [
    "closing + its window-closed returns to closed (#114)",
    closing,
    ev.windowClosed(win, listener),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],
  [
    "closing + another window-closed keeps the phase",
    closing,
    ev.windowClosed(otherWin, otherListener),
    { next: closing, effects: [{ kind: "remove-listener", listener: otherListener }] },
  ],
  [
    "closing + dispose removes the held listener",
    closing,
    ev.dispose(false),
    { next: closed, effects: [{ kind: "remove-listener", listener }] },
  ],

  // delivery results (#253)
  ["closed + a late preview-sent is ignored", closed, ev.sent(win), stay(closed)],
  [
    "closed + a late preview-failed is ignored",
    closed,
    ev.failed(win, "import", importError),
    stay(closed),
  ],
  ["loading + preview-sent with no failure is a no-op", loading, ev.sent(win), stay(loading)],
  [
    "loading + a first failure is reported",
    loading,
    ev.failed(win, "send", sendError),
    {
      next: { kind: "loading", win, listener, size, failure: sendFailure },
      effects: [{ kind: "report-error", error: sendError }],
    },
  ],
  [
    "ready + a first import failure is reported and recorded",
    ready,
    ev.failed(win, "import", importError),
    {
      next: readyAfterImportFailure,
      effects: [{ kind: "report-error", error: importError }],
    },
  ],
  [
    "ready + the same failure again is not reported",
    readyAfterImportFailure,
    ev.failed(win, "import", importError),
    stay(readyAfterImportFailure),
  ],
  [
    "ready + the same stage with another error keeps the first error",
    readyAfterImportFailure,
    ev.failed(win, "import", laterImportError),
    stay(readyAfterImportFailure),
  ],
  [
    "ready + a different failure is reported",
    readyAfterImportFailure,
    ev.failed(win, "send", sendError),
    {
      next: { kind: "ready", win, listener, size, failure: sendFailure },
      effects: [{ kind: "report-error", error: sendError }],
    },
  ],
  [
    "ready + preview-sent clears the recorded failure",
    readyAfterImportFailure,
    ev.sent(win),
    stay(ready),
  ],
  [
    "ready + a result from another window is ignored",
    ready,
    ev.failed(otherWin, "import", importError),
    stay(ready),
  ],
  [
    "ready + a sent result from another window is ignored",
    readyAfterImportFailure,
    ev.sent(otherWin),
    stay(readyAfterImportFailure),
  ],
  [
    "ready + update-size keeps the recorded failure",
    readyAfterImportFailure,
    ev.resize(true),
    {
      next: { kind: "loading", win, listener, size: nextSize, failure: importFailure },
      effects: [{ kind: "load-page", win, size: nextSize }],
    },
  ],
  ["closing + a late preview-sent is ignored", closing, ev.sent(win), stay(closing)],
  [
    "closing + a late preview-failed is ignored",
    closing,
    ev.failed(win, "send", sendError),
    stay(closing),
  ],
];

describe("reducePreview", () => {
  it.each(rows)("%s", (_name, phase, event, expected) => {
    expect(reducePreview(phase, event)).toStrictEqual(expected);
  });

  it("covers every (phase, event) pair", () => {
    const pairs = new Set(rows.map(([, phase, event]) => `${phase.kind}:${event.kind}`));
    expect(pairs.size).toBe(4 * 10);
  });

  it("keeps the same phase object when a send succeeds with no failure recorded", () => {
    expect(reducePreview(ready, ev.sent(win)).next).toBe(ready);
    expect(reducePreview(loading, ev.sent(win)).next).toBe(loading);
  });

  it("does not mutate its input", () => {
    const frozen = Object.freeze({ ...ready });
    expect(() => reducePreview(frozen, ev.resize(true))).not.toThrow();
    expect(frozen).toStrictEqual(ready);
  });
});

describe("trackedWindow", () => {
  it("returns the window only while loading or ready", () => {
    expect(trackedWindow(closed)).toBeNull();
    expect(trackedWindow(loading)).toBe(win);
    expect(trackedWindow(ready)).toBe(win);
    expect(trackedWindow(closing)).toBeNull();
  });
});

describe("reportedFailure", () => {
  it("returns the reported error only while loading or ready", () => {
    expect(reportedFailure(closed)).toBeNull();
    expect(reportedFailure(closing)).toBeNull();
    expect(reportedFailure(ready)).toBeNull();
    expect(reportedFailure(loading)).toBeNull();
    expect(reportedFailure(readyAfterImportFailure)).toBe(importError);
    expect(reportedFailure({ kind: "loading", win, listener, size, failure: sendFailure })).toBe(
      sendError,
    );
  });
});
