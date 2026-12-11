/**
 * Lifecycle of the PreviewManager window, as one union (see
 * `.claude/skills/modeling-state-transitions` and specs/preview_manager.qnt,
 * which uses the same phase names).
 *
 * - `loading`: a window is open and its page has not acked "preview-ready"
 *   yet (after open() or an updateSize() reload, #280).
 * - `ready`: the page acked; frames are delivered.
 * - `closing`: close() closed the window, but its "closed" event has not
 *   arrived yet, so its "preview-ready" listener is still registered and still
 *   the manager's to remove (#114).
 *
 * `size` lives in every phase because updateSize() records it whatever the
 * phase, and open() reads it.
 *
 * `failure` is the last delivery failure reported for the tracked window
 * (#253): a failure is reported through the bridge only when its stage
 * differs from it, and a successful send clears it. It keeps the error that
 * was reported (the first of a streak), which `reportedFailure` hands to the
 * bridge's `previewFailure` getter. A new window starts at `"none"`; closing
 * and closed phases have no failure.
 */
export type PreviewSize = { readonly width: number; readonly height: number };

/** The only part of a BrowserWindow the reducer reads. */
export type PreviewWindow = { readonly webContents: { readonly id: number } };

/** Where a preview delivery failed. */
export type PreviewFailureStage = "import" | "send";

/** The last reported delivery failure of the tracked window, with the error that was reported. */
export type PreviewFailure =
  | { readonly stage: "none" }
  | { readonly stage: PreviewFailureStage; readonly error: Error };

const NO_FAILURE: PreviewFailure = { stage: "none" };

export type PreviewPhase<W extends PreviewWindow, L> =
  | { readonly kind: "closed"; readonly size: PreviewSize }
  | {
      readonly kind: "loading";
      readonly win: W;
      readonly listener: L;
      readonly size: PreviewSize;
      readonly failure: PreviewFailure;
    }
  | {
      readonly kind: "ready";
      readonly win: W;
      readonly listener: L;
      readonly size: PreviewSize;
      readonly failure: PreviewFailure;
    }
  | { readonly kind: "closing"; readonly listener: L; readonly size: PreviewSize };

/**
 * `alive` is the environment fact "the tracked window exists and is not
 * destroyed" (the user can close it from the title bar before its "closed"
 * event fires). `window-created` / `window-closed` carry the window and
 * listener the driver created back into the reducer. `preview-sent` /
 * `preview-failed` carry a delivery's outcome back for the window it was sent
 * to; it may no longer be the tracked one.
 */
export type PreviewEvent<W extends PreviewWindow, L, F> =
  | { readonly kind: "open"; readonly alive: boolean }
  | { readonly kind: "window-created"; readonly win: W; readonly listener: L }
  | { readonly kind: "preview-ready"; readonly senderId: number; readonly alive: boolean }
  | { readonly kind: "send"; readonly frame: F; readonly alive: boolean }
  | { readonly kind: "update-size"; readonly size: PreviewSize; readonly alive: boolean }
  | { readonly kind: "close"; readonly alive: boolean }
  | { readonly kind: "window-closed"; readonly win: W; readonly listener: L }
  | { readonly kind: "dispose"; readonly alive: boolean }
  | { readonly kind: "preview-sent"; readonly win: W }
  | {
      readonly kind: "preview-failed";
      readonly win: W;
      readonly stage: PreviewFailureStage;
      readonly error: Error;
    };

export type PreviewEffect<W extends PreviewWindow, L, F> =
  | { readonly kind: "create-window"; readonly size: PreviewSize }
  | { readonly kind: "load-page"; readonly win: W; readonly size: PreviewSize }
  | { readonly kind: "send-frame"; readonly win: W; readonly frame: F }
  | { readonly kind: "close-window"; readonly win: W }
  | { readonly kind: "remove-listener"; readonly listener: L }
  | { readonly kind: "report-error"; readonly error: Error };

export type PreviewStep<W extends PreviewWindow, L, F> = {
  readonly next: PreviewPhase<W, L>;
  readonly effects: readonly PreviewEffect<W, L, F>[];
};

type OpenPhase<W extends PreviewWindow, L> = Extract<
  PreviewPhase<W, L>,
  { kind: "loading" | "ready" }
>;

const unchanged = <W extends PreviewWindow, L, F>(
  phase: PreviewPhase<W, L>,
): PreviewStep<W, L, F> => ({
  next: phase,
  effects: [],
});

const loadingFrom = <W extends PreviewWindow, L, F>(
  event: Extract<PreviewEvent<W, L, F>, { kind: "window-created" }>,
  size: PreviewSize,
): PreviewStep<W, L, F> => ({
  next: { kind: "loading", win: event.win, listener: event.listener, size, failure: NO_FAILURE },
  effects: [],
});

const reduceClosed = <W extends PreviewWindow, L, F>(
  phase: Extract<PreviewPhase<W, L>, { kind: "closed" }>,
  event: PreviewEvent<W, L, F>,
): PreviewStep<W, L, F> => {
  switch (event.kind) {
    case "open":
      return { next: phase, effects: [{ kind: "create-window", size: phase.size }] };
    case "window-created":
      return loadingFrom(event, phase.size);
    case "update-size":
      return unchanged({ kind: "closed", size: event.size });
    case "window-closed":
      return { next: phase, effects: [{ kind: "remove-listener", listener: event.listener }] };
    case "preview-ready":
    case "send":
    case "close":
    case "dispose":
    case "preview-sent":
    case "preview-failed":
      return unchanged(phase);
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled preview event: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const readyOnAck = <W extends PreviewWindow, L>(
  phase: OpenPhase<W, L>,
  senderId: number,
  alive: boolean,
): PreviewPhase<W, L> => {
  if (!alive || senderId !== phase.win.webContents.id) return phase;
  return { ...phase, kind: "ready" };
};

/**
 * A delivery failed for the tracked window: report it unless it repeats the
 * last reported failure (#253).
 */
const recordFailure = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  event: Extract<PreviewEvent<W, L, F>, { kind: "preview-failed" }>,
): PreviewStep<W, L, F> => {
  if (event.win !== phase.win || event.stage === phase.failure.stage) return unchanged(phase);
  return {
    next: { ...phase, failure: { stage: event.stage, error: event.error } },
    effects: [{ kind: "report-error", error: event.error }],
  };
};

/** A delivery to the tracked window succeeded: clear the recorded failure. */
const clearFailure = <W extends PreviewWindow, L>(
  phase: OpenPhase<W, L>,
  win: W,
): PreviewPhase<W, L> => {
  if (win !== phase.win || phase.failure.stage === "none") return phase;
  return { ...phase, failure: NO_FAILURE };
};

const reduceOpen = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  event: PreviewEvent<W, L, F>,
): PreviewStep<W, L, F> => {
  switch (event.kind) {
    case "open":
      // A window the user closed from the title bar is replaced; its own
      // "closed" handler still removes its listener later.
      if (event.alive) return unchanged(phase);
      return { next: phase, effects: [{ kind: "create-window", size: phase.size }] };
    case "window-created":
      return loadingFrom(event, phase.size);
    case "preview-ready":
      return unchanged(readyOnAck(phase, event.senderId, event.alive));
    case "send":
      if (phase.kind !== "ready" || !event.alive) return unchanged(phase);
      return { next: phase, effects: [{ kind: "send-frame", win: phase.win, frame: event.frame }] };
    case "update-size":
      if (!event.alive) return unchanged({ ...phase, size: event.size });
      // The reloaded page is not ready until it acks again (#280).
      return {
        next: { ...phase, kind: "loading", size: event.size },
        effects: [{ kind: "load-page", win: phase.win, size: event.size }],
      };
    case "close":
      if (!event.alive) return unchanged(phase);
      return {
        next: { kind: "closing", listener: phase.listener, size: phase.size },
        effects: [{ kind: "close-window", win: phase.win }],
      };
    case "window-closed": {
      const removeListener: PreviewEffect<W, L, F> = {
        kind: "remove-listener",
        listener: event.listener,
      };
      // "closed" arrives on a later tick; only the tracked window's own event
      // closes the phase (#114).
      if (event.win !== phase.win) return { next: phase, effects: [removeListener] };
      return { next: { kind: "closed", size: phase.size }, effects: [removeListener] };
    }
    case "dispose":
      return {
        next: { kind: "closed", size: phase.size },
        effects: [
          { kind: "remove-listener", listener: phase.listener },
          ...(event.alive
            ? [{ kind: "close-window", win: phase.win } satisfies PreviewEffect<W, L, F>]
            : []),
        ],
      };
    case "preview-sent":
      return unchanged(clearFailure(phase, event.win));
    case "preview-failed":
      return recordFailure(phase, event);
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled preview event: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const reduceClosing = <W extends PreviewWindow, L, F>(
  phase: Extract<PreviewPhase<W, L>, { kind: "closing" }>,
  event: PreviewEvent<W, L, F>,
): PreviewStep<W, L, F> => {
  switch (event.kind) {
    case "open":
      return { next: phase, effects: [{ kind: "create-window", size: phase.size }] };
    case "window-created":
      return loadingFrom(event, phase.size);
    case "update-size":
      return unchanged({ ...phase, size: event.size });
    case "window-closed": {
      const removeListener: PreviewEffect<W, L, F> = {
        kind: "remove-listener",
        listener: event.listener,
      };
      if (event.listener !== phase.listener) return { next: phase, effects: [removeListener] };
      return { next: { kind: "closed", size: phase.size }, effects: [removeListener] };
    }
    case "dispose":
      return {
        next: { kind: "closed", size: phase.size },
        effects: [{ kind: "remove-listener", listener: phase.listener }],
      };
    case "preview-ready":
    case "send":
    case "close":
    case "preview-sent":
    case "preview-failed":
      return unchanged(phase);
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled preview event: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/** Pure: the next phase and the effects the driver runs, in order. */
export const reducePreview = <W extends PreviewWindow, L, F>(
  phase: PreviewPhase<W, L>,
  event: PreviewEvent<W, L, F>,
): PreviewStep<W, L, F> => {
  switch (phase.kind) {
    case "closed":
      return reduceClosed(phase, event);
    case "loading":
    case "ready":
      return reduceOpen(phase, event);
    case "closing":
      return reduceClosing(phase, event);
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled preview phase: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/** The window the phase tracks — the one exhaustive accessor the driver uses. */
export const trackedWindow = <W extends PreviewWindow, L>(phase: PreviewPhase<W, L>): W | null => {
  switch (phase.kind) {
    case "loading":
    case "ready":
      return phase.win;
    case "closed":
    case "closing":
      return null;
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled preview phase: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

const failureError = (failure: PreviewFailure): Error | null => {
  switch (failure.stage) {
    case "none":
      return null;
    case "import":
    case "send":
      return failure.error;
    default: {
      const _exhaustive: never = failure;
      throw new Error(`unhandled preview failure: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

/**
 * The error last reported for the tracked window, or `null` when its last
 * delivery succeeded, nothing failed yet, or no window is tracked.
 */
export const reportedFailure = <W extends PreviewWindow, L>(
  phase: PreviewPhase<W, L>,
): Error | null => {
  switch (phase.kind) {
    case "loading":
    case "ready":
      return failureError(phase.failure);
    case "closed":
    case "closing":
      return null;
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled preview phase: ${JSON.stringify(_exhaustive)}`);
    }
  }
};
