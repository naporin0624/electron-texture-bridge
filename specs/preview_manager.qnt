// Model of packages/renderer/src/preview-manager.ts and its phase reducer
// (packages/renderer/src/preview-manager-phase.ts). The phase names mirror
// the TypeScript union one-to-one:
//   Closed | Loading(win) | Ready(win) | Closing(listenerWin)
// A window's "preview-ready" listener is identified by the id of the window
// it was registered for.
//
// Electron facts the model relies on:
// - BrowserWindow.close() is asynchronous: the window reports
//   isDestroyed() === true right away, but its "closed" event fires on a
//   later tick.
// - The user can close the preview window themselves (title-bar button).
// - loadFile() (open, updateSize) reloads the page; it is not ready until
//   the page acks "preview-ready".
//
// The tracked window's "closed" handler removes that window's own listener
// and returns the manager to Closed only while the phase still belongs to
// that window (#114). updateSize() puts a Ready window back into Loading
// (#280).
//
// Preview delivery results come back asynchronously (#253), for any window
// that was ever sent a frame — including one the phase no longer tracks
// (closed, closing, or replaced by a re-open). A failure (import or send) of
// the tracked window is reported through the bridge's "previewError" event
// only when it differs from the last reported failure; a successful send
// resets it. Results for a window the phase does not track are ignored. A
// re-opened window starts with no failure, and closing / closed phases have
// none (TS: `failure` lives only in loading / ready; the bridge's
// `previewFailure` getter reads it).
//
// Run with a main module (--max-steps=12 --max-samples=30000 --seed=1):
//   pnpm exec quint run specs/preview_manager.qnt --main=correct --invariant=<inv>   # every invariant holds
//   pnpm exec quint run specs/preview_manager.qnt --main=bugReloadKeepsReady      --invariant=noSendWhileReloading  # violated
//   pnpm exec quint run specs/preview_manager.qnt --main=bugClosedIgnoresIdentity --invariant=noOrphanWindow        # violated
//   pnpm exec quint run specs/preview_manager.qnt --main=bugClosedKeepsListener   --invariant=noLeakedListener      # violated
//   pnpm exec quint run specs/preview_manager.qnt --main=bugOpenSkipsListener     --invariant=trackedListener       # violated
//   pnpm exec quint run specs/preview_manager.qnt --main=bugReportEveryFailure    --invariant=noRepeatedReport      # violated
//   pnpm exec quint run specs/preview_manager.qnt --main=bugResultIgnoresWindow   --invariant=failureMatchesTracked # violated
//   pnpm exec quint run specs/preview_manager.qnt --main=bugReopenKeepsFailure    --invariant=failureMatchesTracked # violated
module preview_manager {
  // updateSize() moves Ready back to Loading (#280). False: it stays Ready.
  const RESET_READY_ON_RELOAD: bool
  // The "closed" handler only closes the phase of its own window (#114).
  // False: any window's "closed" event closes the tracked phase.
  const CLOSED_CHECKS_IDENTITY: bool
  // The "closed" handler removes its window's listener. False: it leaks.
  const CLOSED_REMOVES_LISTENER: bool
  // open() registers the new window's listener. False: it does not.
  const OPEN_REGISTERS_LISTENER: bool
  // A failure is reported only when it changes (#253). False: every failure.
  const DEDUPE_FAILURES: bool
  // A delivery result only counts for the window the phase tracks. False:
  // any window's result (an old window's, or one settling while closing or
  // closed) updates and reports the failure.
  const RESULTS_CHECK_WINDOW: bool
  // open() starts the new window with no failure. False: it keeps the last.
  const OPEN_RESETS_FAILURE: bool

  type WinState = WinOpen | WinClosing | WinClosed
  type Phase = Closed | Loading(int) | Ready(int) | Closing(int)

  // ---- implementation state ----
  var phase: Phase

  // The last reported delivery failure of the tracked window:
  // "none" | "import" | "send" (TS: the `failure` field of loading/ready;
  // "none" while closing / closed, where TS has no failure).
  var failure: str

  // ---- environment state ----
  var windows: int -> WinState // every BrowserWindow ever created
  var ipcListeners: Set[int] // "preview-ready" listeners on ipcMain, by window
  var loading: Set[int] // windows whose page is (re)loading and has not acked
  var nextId: int

  // ---- ghost ----
  var sentWhileLoading: bool // sendFrame() reached a page that had not acked
  var repeatedReport: bool // the same failure was reported twice in a row for a window
  var outcomes: int -> str // each window's last settled delivery ("none" = ok or none yet)
  var reported: int -> str // each window's last reported failure since its last ok

  pure val MAX_WINDOWS = 4

  // The window the phase tracks (0 = none).
  pure def trackedWin(p: Phase): int = match p {
    | Closed => 0
    | Loading(w) => w
    | Ready(w) => w
    | Closing(_) => 0
  }

  // The window whose listener the phase holds (0 = none).
  pure def listenerOf(p: Phase): int = match p {
    | Closed => 0
    | Loading(w) => w
    | Ready(w) => w
    | Closing(w) => w
  }

  val isOpen: bool = trackedWin(phase) != 0 and windows.get(trackedWin(phase)) == WinOpen

  action init = all {
    phase' = Closed,
    windows' = Map(),
    ipcListeners' = Set(),
    loading' = Set(),
    nextId' = 1,
    sentWhileLoading' = false,
    failure' = "none",
    repeatedReport' = false,
    outcomes' = Map(),
    reported' = Map(),
  }

  // open: when not open, create a window, register its listener, load it.
  action open = all {
    not(isOpen),
    nextId <= MAX_WINDOWS,
    phase' = Loading(nextId),
    windows' = windows.put(nextId, WinOpen),
    ipcListeners' = if (OPEN_REGISTERS_LISTENER) ipcListeners.union(Set(nextId)) else ipcListeners,
    loading' = loading.union(Set(nextId)),
    nextId' = nextId + 1,
    sentWhileLoading' = sentWhileLoading,
    failure' = if (OPEN_RESETS_FAILURE) "none" else failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes.put(nextId, "none"),
    reported' = reported.put(nextId, "none"),
  }

  // close: an open window closes; its listener stays until "closed".
  action close = all {
    isOpen,
    phase' = Closing(listenerOf(phase)),
    windows' = windows.set(trackedWin(phase), WinClosing),
    ipcListeners' = ipcListeners,
    loading' = loading,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = "none",
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  // dispose: remove the held listener, close an open window, end in Closed.
  action dispose = all {
    phase' = Closed,
    ipcListeners' = ipcListeners.exclude(Set(listenerOf(phase))),
    windows' = if (isOpen) windows.set(trackedWin(phase), WinClosing) else windows,
    loading' = loading,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = "none",
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  // The user closes window w directly.
  action userClose(w: int): bool = all {
    windows.get(w) == WinOpen,
    windows' = windows.set(w, WinClosing),
    phase' = phase,
    ipcListeners' = ipcListeners,
    loading' = loading,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  pure def closedPhase(p: Phase, w: int): Phase = match p {
    | Closed => Closed
    | Loading(x) => if (x == w or not(CLOSED_CHECKS_IDENTITY)) Closed else p
    | Ready(x) => if (x == w or not(CLOSED_CHECKS_IDENTITY)) Closed else p
    | Closing(x) => if (x == w) Closed else p
  }

  // Electron fires "closed" for w: remove w's listener; close the phase
  // only if it still belongs to w.
  action closedEvent(w: int): bool = all {
    windows.get(w) == WinClosing,
    windows' = windows.set(w, WinClosed),
    phase' = closedPhase(phase, w),
    ipcListeners' = if (CLOSED_REMOVES_LISTENER) ipcListeners.exclude(Set(w)) else ipcListeners,
    loading' = loading.exclude(Set(w)),
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = if (trackedWin(closedPhase(phase, w)) == 0) "none" else failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  pure def readyPhase(p: Phase, w: int, alive: bool): Phase = match p {
    | Closed => p
    | Loading(x) => if (x == w and alive) Ready(x) else p
    | Ready(_) => p
    | Closing(_) => p
  }

  // The page of window w acks "preview-ready"; a registered listener hears it.
  action previewReady(w: int): bool = all {
    loading.contains(w),
    windows.get(w) == WinOpen,
    ipcListeners.size() > 0,
    loading' = loading.exclude(Set(w)),
    phase' = readyPhase(phase, w, isOpen),
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  pure def reloadPhase(p: Phase): Phase = match p {
    | Closed => p
    | Loading(x) => Loading(x)
    | Ready(x) => if (RESET_READY_ON_RELOAD) Loading(x) else Ready(x)
    | Closing(_) => p
  }

  // updateSize: an open window reloads its page.
  action updateSize = all {
    isOpen,
    loading' = loading.union(Set(trackedWin(phase))),
    phase' = reloadPhase(phase),
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  pure def isReady(p: Phase): bool = match p {
    | Closed => false
    | Loading(_) => false
    | Ready(_) => true
    | Closing(_) => false
  }

  // sendFrame: only an open, Ready window receives a frame.
  action sendFrame = all {
    isOpen,
    isReady(phase),
    sentWhileLoading' = (sentWhileLoading or loading.contains(trackedWin(phase))),
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
    phase' = phase,
    windows' = windows,
    ipcListeners' = ipcListeners,
    loading' = loading,
    nextId' = nextId,
  }

  // A delivery to window w settles: "ok", or a failure at "import" or
  // "send". w may be any window that was ever created — the result can
  // settle after close(), dispose() or a re-open. Only the tracked window's
  // result counts; a failure is reported unless it repeats the last one.
  action previewResult(w: int, outcome: str): bool = all {
    windows.keys().contains(w),
    val counts = trackedWin(phase) == w or not(RESULTS_CHECK_WINDOW)
    val stage = if (outcome == "ok") "none" else outcome
    val reports = counts and outcome != "ok" and (not(DEDUPE_FAILURES) or outcome != failure)
    all {
      failure' = if (counts) stage else failure,
      outcomes' = outcomes.set(w, stage),
      reported' = if (reports or outcome == "ok") reported.set(w, stage) else reported,
      repeatedReport' = (repeatedReport or (reports and reported.get(w) == outcome)),
      phase' = phase,
      windows' = windows,
      ipcListeners' = ipcListeners,
      loading' = loading,
      nextId' = nextId,
      sentWhileLoading' = sentWhileLoading,
    },
  }

  action step = {
    nondet w = 1.to(MAX_WINDOWS).oneOf()
    nondet outcome = Set("ok", "import", "send").oneOf()
    any {
      all { windows.keys().contains(w), previewResult(w, outcome) },
      open,
      close,
      dispose,
      updateSize,
      sendFrame,
      all { windows.keys().contains(w), userClose(w) },
      all { windows.keys().contains(w), closedEvent(w) },
      all { windows.keys().contains(w), previewReady(w) },
    }
  }

  // ---- invariants ----

  // Every open preview window is the one the phase tracks; otherwise
  // dispose() cannot close it and sendFrame() stops feeding it (#114).
  val noOrphanWindow: bool =
    windows.keys().forall(w => windows.get(w) == WinOpen implies trackedWin(phase) == w)

  // A "preview-ready" listener never outlives its window.
  val noLeakedListener: bool =
    ipcListeners.forall(w => windows.get(w) != WinClosed)

  // The tracked open window holds its own registered listener. (Between
  // close() and the old window's "closed" event the old listener is still
  // registered too; it hears the new window's ack redundantly, which is
  // idempotent, until "closed" removes it.)
  val trackedListener: bool =
    isOpen implies (listenerOf(phase) == trackedWin(phase) and ipcListeners.contains(trackedWin(phase)))

  // sendFrame() never delivers to a page that is (re)loading (#280).
  val noSendWhileReloading: bool = not(sentWhileLoading)

  // The same delivery failure of a window is not reported twice in a row:
  // `reported` is the observer's log of what each window reported, kept
  // apart from the implementation's `failure` (#253).
  val noRepeatedReport: bool = not(repeatedReport)

  // The failure the bridge exposes (`previewFailure`) is the tracked
  // window's own last delivery outcome, and none while nothing is tracked:
  // results from an old window or after close are ignored, and a re-opened
  // window starts clean (#253).
  val failureMatchesTracked: bool =
    failure == (if (trackedWin(phase) == 0) "none" else outcomes.get(trackedWin(phase)))
}

module correct {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true).*
}

module bugReloadKeepsReady {
  import preview_manager(RESET_READY_ON_RELOAD = false, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true).*
}

module bugClosedIgnoresIdentity {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = false, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true).*
}

module bugClosedKeepsListener {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = false, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true).*
}

module bugOpenSkipsListener {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = false, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true).*
}

module bugReportEveryFailure {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = false, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true).*
}

module bugResultIgnoresWindow {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = false, OPEN_RESETS_FAILURE = true).*
}

module bugReopenKeepsFailure {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = false).*
}
