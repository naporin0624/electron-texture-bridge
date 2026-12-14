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
 * `page` ties readiness to one page, not to the window (#291). Every load
 * the manager starts carries a new `token` in the page URL (`?t=`), and the
 * page echoes it in its "preview-ready" ack; an ack with another token (an
 * old page that finished its init late) is ignored. `started` is the last of
 * the manager's own loads that has started navigating. A main-frame
 * navigation with a newer token is one of those loads starting; any other
 * (the page reloading itself, or navigating away) puts the window back into
 * `loading` and reloads it with a new token, so an ack the replaced page
 * still has in flight no longer matches. A renderer crash goes back to
 * `loading` and invalidates the token the same way (and moves `started` up
 * to the old token, so a load issued before the crash no longer counts as
 * the manager's own); the page stays down until something reloads it.
 *
 * A reload decided inside a navigation event is not started there:
 * Electron fails a load started inside "did-start-navigation" with
 * ERR_FAILED (electron/electron#48004). The reducer schedules it
 * (`schedule-reload`), and when the timer fires (`reload-due`) it loads the
 * page only if the window is still tracked and the token is still the one
 * it waits for. A failed load of the current token (`load-failed`) is
 * retried the same way, so `loading` always has a way out. Retries back off
 * (250 ms, doubling, capped at 5 s) while `page.loadFailure` counts the
 * consecutive failures and keeps the first one's error; that error is
 * reported once (`report-error`) and read through `reportedFailure` until an
 * ack or updateSize() ends the run.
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

/** The page the tracked window shows or is loading (#291). */
export type PreviewPage = {
  /** The token the current page must echo in its ack. */
  readonly token: number;
  /** The token of the last of the manager's own loads that started navigating (0: none yet). */
  readonly started: number;
  /** The run of consecutive failed loads since the last ack or updateSize() (#291). */
  readonly loadFailure: PreviewLoadFailure;
};

/** A run of consecutive failed page loads, with the error of its first failure (the one reported). */
export type PreviewLoadFailure =
  | { readonly kind: "none" }
  | { readonly kind: "failing"; readonly count: number; readonly error: Error };

const NOT_FAILING: PreviewLoadFailure = { kind: "none" };

/** The run after one more failed load: the first failure starts it and supplies its error. */
type FailingLoad = Extract<PreviewLoadFailure, { kind: "failing" }>;

const nextLoadFailure = (current: PreviewLoadFailure, error: Error): FailingLoad => {
  switch (current.kind) {
    case "none":
      return { kind: "failing", count: 1, error };
    case "failing":
      return { ...current, count: current.count + 1 };
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = current;
      throw new Error(`unhandled load failure: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** The first retry delay after a failed page load. */
export const LOAD_RETRY_BASE_MS = 250;
/** The longest retry delay after failed page loads. */
export const LOAD_RETRY_MAX_MS = 5000;

/** The delay before the retry after `failures` consecutive failed loads (1 = the first). */
export const loadRetryDelay = (failures: number): number =>
  Math.min(LOAD_RETRY_BASE_MS * 2 ** (failures - 1), LOAD_RETRY_MAX_MS);

/** The token of a new window's first page load. */
export const FIRST_PAGE_TOKEN = 1;

const FIRST_PAGE: PreviewPage = { token: FIRST_PAGE_TOKEN, started: 0, loadFailure: NOT_FAILING };

export type PreviewPhase<W extends PreviewWindow, L> =
  | { readonly kind: "closed"; readonly size: PreviewSize }
  | {
      readonly kind: "loading";
      readonly win: W;
      readonly listener: L;
      readonly size: PreviewSize;
      readonly page: PreviewPage;
      readonly failure: PreviewFailure;
    }
  | {
      readonly kind: "ready";
      readonly win: W;
      readonly listener: L;
      readonly size: PreviewSize;
      readonly page: PreviewPage;
      readonly failure: PreviewFailure;
    }
  | { readonly kind: "closing"; readonly listener: L; readonly size: PreviewSize };

/**
 * `alive` is the environment fact "the tracked window exists and is not
 * destroyed" (the user can close it from the title bar before its "closed"
 * event fires). `window-created` / `window-closed` carry the window and
 * listener the driver created back into the reducer. `preview-sent` /
 * `preview-failed` carry a delivery's outcome back for the window it was sent
 * to; it may no longer be the tracked one. `preview-ready` carries the token
 * the page echoed (`null`: none, or not a number), `navigation-started` the
 * token in the URL a main-frame, cross-document navigation of `win` is
 * loading (`null`: none), and `render-process-gone` the window whose
 * renderer died. `reload-due` is a scheduled reload's timer firing, and
 * `load-failed` a page load of `win` that failed (its URL token, `null`:
 * none, and the error to report).
 */
export type PreviewEvent<W extends PreviewWindow, L, F> =
  | { readonly kind: "open"; readonly alive: boolean }
  | { readonly kind: "window-created"; readonly win: W; readonly listener: L }
  | {
      readonly kind: "preview-ready";
      readonly senderId: number;
      readonly token: number | null;
      readonly alive: boolean;
    }
  | { readonly kind: "navigation-started"; readonly win: W; readonly token: number | null }
  | { readonly kind: "render-process-gone"; readonly win: W }
  | {
      readonly kind: "reload-due";
      readonly win: W;
      readonly token: number;
      readonly alive: boolean;
    }
  | {
      readonly kind: "load-failed";
      readonly win: W;
      readonly token: number | null;
      readonly error: Error;
    }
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
  | {
      readonly kind: "load-page";
      readonly win: W;
      readonly size: PreviewSize;
      readonly token: number;
    }
  | {
      readonly kind: "schedule-reload";
      readonly win: W;
      readonly token: number;
      /** 0 after a navigation (as soon as the event returns); the backoff delay after a failure. */
      readonly delayMs: number;
    }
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
  next: {
    kind: "loading",
    win: event.win,
    listener: event.listener,
    size,
    page: FIRST_PAGE,
    failure: NO_FAILURE,
  },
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
    case "navigation-started":
    case "render-process-gone":
    case "reload-due":
    case "load-failed":
    case "send":
    case "close":
    case "dispose":
    case "preview-sent":
    case "preview-failed":
      return unchanged(phase);
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled preview event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/** Only the current page's ack — its window, its token — makes the phase ready (#291). */
const readyOnAck = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  event: Extract<PreviewEvent<W, L, F>, { kind: "preview-ready" }>,
): PreviewPhase<W, L> => {
  if (!event.alive || event.senderId !== phase.win.webContents.id) return phase;
  if (event.token !== phase.page.token) return phase;
  return { ...phase, kind: "ready", page: { ...phase.page, loadFailure: NOT_FAILING } };
};

/** Reload the tracked window's page with the next token; it is not ready until that page acks. */
const reloadPage = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  size: PreviewSize,
): PreviewStep<W, L, F> => {
  const token = phase.page.token + 1;
  return {
    next: {
      ...phase,
      kind: "loading",
      size,
      page: { ...phase.page, token, loadFailure: NOT_FAILING },
    },
    effects: [{ kind: "load-page", win: phase.win, size, token }],
  };
};

/**
 * Like `reloadPage`, but the load waits for `reload-due`: it is decided
 * inside an Electron event, where a new load would fail (#291).
 */
const scheduleReload = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  loadFailure: PreviewLoadFailure,
  delayMs: number,
): PreviewStep<W, L, F> => {
  const token = phase.page.token + 1;
  return {
    next: { ...phase, kind: "loading", page: { ...phase.page, token, loadFailure } },
    effects: [{ kind: "schedule-reload", win: phase.win, token, delayMs }],
  };
};

/** One of the manager's own loads, newer than the last one that started. */
const isOwnLoad = (page: PreviewPage, token: number | null): token is number =>
  token !== null && token > page.started && token <= page.token;

/**
 * A main-frame navigation of the tracked window. Its own load starting only
 * records that it started; any other navigation replaces the page the
 * manager waited for, so it reloads with a new token (#291).
 */
const onNavigation = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  event: Extract<PreviewEvent<W, L, F>, { kind: "navigation-started" }>,
): PreviewStep<W, L, F> => {
  if (event.win !== phase.win) return unchanged(phase);
  if (isOwnLoad(phase.page, event.token)) {
    return unchanged({ ...phase, page: { ...phase.page, started: event.token } });
  }
  return scheduleReload(phase, phase.page.loadFailure, 0);
};

/** A scheduled reload is due: load the page only if it is still the one waited for. */
const onReloadDue = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  event: Extract<PreviewEvent<W, L, F>, { kind: "reload-due" }>,
): PreviewStep<W, L, F> => {
  if (!event.alive || event.win !== phase.win || event.token !== phase.page.token) {
    return unchanged(phase);
  }
  return {
    next: phase,
    effects: [{ kind: "load-page", win: phase.win, size: phase.size, token: event.token }],
  };
};

/**
 * The load of the current token failed: retry it with a new token after the
 * backoff delay. The first failure of a run is reported; later ones are not.
 */
const onLoadFailed = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  event: Extract<PreviewEvent<W, L, F>, { kind: "load-failed" }>,
): PreviewStep<W, L, F> => {
  if (event.win !== phase.win || event.token !== phase.page.token) return unchanged(phase);
  const loadFailure = nextLoadFailure(phase.page.loadFailure, event.error);
  const retry = scheduleReload<W, L, F>(phase, loadFailure, loadRetryDelay(loadFailure.count));
  if (phase.page.loadFailure.kind === "failing") return retry;
  return {
    next: retry.next,
    effects: [{ kind: "report-error", error: event.error }, ...retry.effects],
  };
};

/**
 * The tracked window's renderer died: back to loading, and an ack it sent
 * before dying no longer matches (#291). The page stays down until it is
 * reloaded; that navigation then gets a new token.
 */
const onRendererGone = <W extends PreviewWindow, L, F>(
  phase: OpenPhase<W, L>,
  win: W,
): PreviewStep<W, L, F> => {
  if (win !== phase.win) return unchanged(phase);
  return unchanged({
    ...phase,
    kind: "loading",
    page: { ...phase.page, token: phase.page.token + 1, started: phase.page.token },
  });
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
      return unchanged(readyOnAck(phase, event));
    case "navigation-started":
      return onNavigation(phase, event);
    case "render-process-gone":
      return onRendererGone(phase, event.win);
    case "reload-due":
      return onReloadDue(phase, event);
    case "load-failed":
      return onLoadFailed(phase, event);
    case "send":
      if (phase.kind !== "ready" || !event.alive) return unchanged(phase);
      return { next: phase, effects: [{ kind: "send-frame", win: phase.win, frame: event.frame }] };
    case "update-size":
      if (!event.alive) return unchanged({ ...phase, size: event.size });
      // The reloaded page is not ready until it acks again (#280), with the
      // new token (#291).
      return reloadPage(phase, event.size);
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
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled preview event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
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
    case "navigation-started":
    case "render-process-gone":
    case "reload-due":
    case "load-failed":
    case "send":
    case "close":
    case "preview-sent":
    case "preview-failed":
      return unchanged(phase);
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = event;
      throw new Error(`unhandled preview event: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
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
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled preview phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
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
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled preview phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const failureError = (failure: PreviewFailure): Error | null => {
  switch (failure.stage) {
    case "none":
      return null;
    case "import":
    case "send":
      return failure.error;
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = failure;
      throw new Error(`unhandled preview failure: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

const loadFailureError = (loadFailure: PreviewLoadFailure): Error | null => {
  switch (loadFailure.kind) {
    case "none":
      return null;
    case "failing":
      return loadFailure.error;
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = loadFailure;
      throw new Error(`unhandled load failure: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};

/**
 * The error last reported for the tracked window, or `null` when its last
 * delivery succeeded, nothing failed yet, or no window is tracked. While its
 * page keeps failing to load, that run's reported load error (#291).
 */
export const reportedFailure = <W extends PreviewWindow, L>(
  phase: PreviewPhase<W, L>,
): Error | null => {
  switch (phase.kind) {
    case "loading":
    case "ready":
      return loadFailureError(phase.page.loadFailure) ?? failureError(phase.failure);
    case "closed":
    case "closing":
      return null;
    // mutator-disable: exhaustive never default; preview phases, events, effects and failures are built only inside preview-manager.ts and preview-manager-phase.ts (not exported from the package entry points), and TS rejects a missing case
    default: {
      const _exhaustive: never = phase;
      throw new Error(`unhandled preview phase: ${JSON.stringify(_exhaustive)}`);
    }
    // mutator-enable
  }
};
