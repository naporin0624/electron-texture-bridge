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
//   the page acks "preview-ready". A load request starts navigating later
//   ("did-start-navigation"); a later loadFile() cancels an earlier one that
//   has not started.
// - The page sends "preview-ready" after its async WebGPU init, so an ack
//   can still be in flight when the page is replaced (an old page's ack,
//   #291).
// - The page can reload itself (Ctrl+R, a reload after a crash). Its URL,
//   and so the token in it, stays the same. Electron fires
//   "did-start-navigation" before the new page runs, so the manager hears
//   the navigation before the new page's ack.
// - The renderer can crash ("render-process-gone"). The dead page never
//   acks; an ack it sent before dying may still be in flight.
//
// Per-page readiness (#291): every loadFile() carries a fresh token in the
// page URL (`?t=`), and the page echoes it in "preview-ready". The manager
// keeps the token it expects (`token`) and the last of its own loads that
// has started (`started`). An ack counts only when it carries `token`. A
// navigation whose token is newer than `started` is one of the manager's own
// loads starting; any other navigation of the tracked window (a reload, or
// a page that navigated away) is followed by a reload with a new token, so
// an ack the replaced page still has in flight no longer matches. A crash
// invalidates the token, moves `started` up to the old token (a load issued
// before the crash is no longer the manager's own), and goes back to Loading.
//
// Loads can fail ("did-fail-load", or loadFile rejecting). A load started
// inside "did-start-navigation" always fails (electron/electron#48004), so a
// reload decided there is scheduled (`deferred`, a timer) and runs when the
// timer fires, only if the window is still tracked and the token is still
// current. A failed load of the current token is retried the same way with a
// new token, backing off (250 ms doubling to 5 s) while `failures` counts the
// consecutive failures; the first failure of a run is reported once, and an
// ack or updateSize() ends the run. Loads may fail forever here (no bound on
// `loadFails`): `canRecover` still holds. `canRecover` checks that an open, alive, Loading window always
// has a way back to Ready; the witness `neverRecoversAfterReissue` shows the
// way is taken.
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
//   pnpm exec quint run specs/preview_manager.qnt --main=bugAckIgnoresToken       --invariant=readyMeansAcked       # violated (#291 stale ack)
//   pnpm exec quint run specs/preview_manager.qnt --main=bugNavigationKeepsReady  --invariant=readyMeansAcked       # violated (#291 reload / crash)
//   pnpm exec quint run specs/preview_manager.qnt --main=bugReloadKeepsToken      --invariant=readyMeansAcked       # violated (#291 old page's ack after a reload)
//   pnpm exec quint run specs/preview_manager.qnt --main=preFix291                --invariant=readyMeansAcked       # violated (the code before #291)
//   pnpm exec quint run specs/preview_manager.qnt --main=bugReloadInsideNavigation --invariant=canRecover           # violated (#291 review: ERR_FAILED, stuck in Loading)
//   pnpm exec quint run specs/preview_manager.qnt --main=bugIgnoresLoadFailure    --invariant=canRecover            # violated (#291 review)
//   pnpm exec quint run specs/preview_manager.qnt --main=bugCrashKeepsStarted     --invariant=canRecover            # violated (#291 review)
//   pnpm exec quint run specs/preview_manager.qnt --main=correct --invariant=neverRecoversAfterReissue              # violated on purpose: a witness that Ready comes back
//   pnpm exec quint run specs/preview_manager.qnt --main=correct --invariant=failuresStayShort --max-steps=25     # violated on purpose: long failure runs are explored
//   pnpm exec quint run specs/preview_manager.qnt --main=bugRetryForeverSilently  --invariant=failureRunReportedOnce # violated (re-review of #317)
//   pnpm exec quint run specs/preview_manager.qnt --main=bugRetryForeverSilently  --invariant=retryBacksOff          # violated (re-review of #317)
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
  // An ack counts only when it carries the expected token (#291). False: any
  // ack from the tracked window counts (the code before #291).
  const ACK_CHECKS_TOKEN: bool
  // A navigation the manager did not start, or a crash, of the tracked
  // window puts it back into Loading (#291). False: Ready survives them.
  const NAVIGATION_RESETS_READY: bool
  // After such a navigation the manager reloads with a new token, and a
  // crash invalidates the token (#291). False: the token stays, so an ack the
  // replaced page still has in flight matches it.
  const RELOAD_REISSUES_TOKEN: bool
  // A reload decided inside "did-start-navigation" runs from a timer
  // (#291 review). False: it starts inside the event and fails at once.
  const DEFER_RELOAD: bool
  // A failed load of the current token is retried with a new token. False:
  // the failure is ignored.
  const HANDLE_LOAD_FAILURE: bool
  // A crash moves `started` up to the old token. False: it keeps `started`,
  // so a load issued before the crash still counts as the manager's own.
  const CRASH_INVALIDATES_STARTED: bool
  // Retries after failed loads back off: 250 ms doubling, capped at 5 s.
  // False: every retry waits 250 ms.
  const BACKOFF_RETRIES: bool
  // The first failure of a run of failed loads is reported once. False:
  // nothing is reported.
  const REPORT_LOAD_FAILURE: bool

  type WinState = WinOpen | WinClosing | WinClosed
  type Phase = Closed | Loading(int) | Ready(int) | Closing(int)

  // ---- implementation state ----
  var phase: Phase

  // The last reported delivery failure of the tracked window:
  // "none" | "import" | "send" (TS: the `failure` field of loading/ready;
  // "none" while closing / closed, where TS has no failure).
  var failure: str

  // The token the tracked window's page must echo, and the last of the
  // manager's own loads that started navigating (TS: `token` / `started` of
  // loading / ready).
  var token: int
  var started: int
  // Consecutive failed loads since the last ack or updateSize() (TS:
  // `page.failures`), and the delay of the last retry scheduled after one.
  var failures: int
  var lastRetryDelay: int

  // ---- environment state ----
  var windows: int -> WinState // every BrowserWindow ever created
  var ipcListeners: Set[int] // "preview-ready" listeners on ipcMain, by window
  var pageTok: int -> int // the token in each window's current page URL (0 = no page yet)
  var pageAlive: int -> bool // the current page's renderer is alive
  var pageAcked: int -> bool // the current page has sent its ack
  var loads: Set[(int, int)] // loadFile(window, token) requests not started yet
  var inflight: Set[(int, int)] // acks (window, token) sent but not yet heard
  var deferred: Set[(int, int)] // scheduled reloads (window, token): timers not fired yet
  var nextId: int

  // ---- ghost ----
  var sentWhileLoading: bool // sendFrame() reached a page that had not acked
  var repeatedReport: bool // the same failure was reported twice in a row for a window
  var outcomes: int -> str // each window's last settled delivery ("none" = ok or none yet)
  var reported: int -> str // each window's last reported failure since its last ok
  var reissued: bool // the manager issued a token because of a navigation or a failed load
  var runReports: int // load failures reported in the current run (since the last reset)

  pure val MAX_WINDOWS = 4
  pure val MAX_TOKEN = 5
  pure val RETRY_BASE_MS = 250
  pure val RETRY_MAX_MS = 5000

  // The retry delay after the n-th consecutive failure (n >= 1).
  pure def backoff(n: int): int = {
    val d = RETRY_BASE_MS * 2^(n - 1)
    if (d > RETRY_MAX_MS) RETRY_MAX_MS else d
  }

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
    pageTok' = Map(),
    pageAlive' = Map(),
    pageAcked' = Map(),
    loads' = Set(),
    inflight' = Set(),
    deferred' = Set(),
    reissued' = false,
    failures' = 0,
    lastRetryDelay' = 0,
    runReports' = 0,
    token' = 0,
    started' = 0,
    nextId' = 1,
    sentWhileLoading' = false,
    failure' = "none",
    repeatedReport' = false,
    outcomes' = Map(),
    reported' = Map(),
  }

  // Environment state no manager action touches directly.
  action keepPages = all {
    pageTok' = pageTok,
    pageAlive' = pageAlive,
    pageAcked' = pageAcked,
    loads' = loads,
    inflight' = inflight,
    deferred' = deferred,
    reissued' = reissued,
  }

  action keepTokens = all {
    token' = token,
    started' = started,
    failures' = failures,
    lastRetryDelay' = lastRetryDelay,
    runReports' = runReports,
  }

  // open: when not open, create a window, register its listener, load it
  // with the first token.
  action open = all {
    not(isOpen),
    nextId <= MAX_WINDOWS,
    phase' = Loading(nextId),
    windows' = windows.put(nextId, WinOpen),
    ipcListeners' = if (OPEN_REGISTERS_LISTENER) ipcListeners.union(Set(nextId)) else ipcListeners,
    pageTok' = pageTok.put(nextId, 0),
    pageAlive' = pageAlive.put(nextId, false),
    pageAcked' = pageAcked.put(nextId, false),
    loads' = loads.union(Set((nextId, 1))),
    inflight' = inflight,
    deferred' = deferred,
    reissued' = reissued,
    token' = 1,
    started' = 0,
    failures' = 0,
    lastRetryDelay' = 0,
    runReports' = 0,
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
    keepPages,
    keepTokens,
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
    keepPages,
    keepTokens,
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
    keepPages,
    keepTokens,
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
  // only if it still belongs to w. The window's page and its pending loads
  // and acks go with it.
  action closedEvent(w: int): bool = all {
    windows.get(w) == WinClosing,
    windows' = windows.set(w, WinClosed),
    phase' = closedPhase(phase, w),
    ipcListeners' = if (CLOSED_REMOVES_LISTENER) ipcListeners.exclude(Set(w)) else ipcListeners,
    pageTok' = pageTok,
    pageAlive' = pageAlive.set(w, false),
    pageAcked' = pageAcked,
    loads' = loads.filter(l => l._1 != w),
    inflight' = inflight.filter(a => a._1 != w),
    deferred' = deferred, // the timers still fire; the reducer ignores them
    reissued' = reissued,
    keepTokens,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = if (trackedWin(closedPhase(phase, w)) == 0) "none" else failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  pure def loadingOf(p: Phase): Phase = match p {
    | Closed => p
    | Loading(x) => Loading(x)
    | Ready(x) => Loading(x)
    | Closing(_) => p
  }

  // ---- the page (environment) ----

  // A loadFile(w, t) request starts navigating: a new page with token t
  // replaces w's page, and pending requests older than t are cancelled. The
  // manager hears "did-start-navigation" for it.
  action navigate(w: int, t: int): bool = all {
    loads.contains((w, t)),
    windows.get(w) == WinOpen,
    pageTok' = pageTok.set(w, t),
    pageAlive' = pageAlive.set(w, true),
    pageAcked' = pageAcked.set(w, false),
    inflight' = inflight,
    hearNavigation(w, t, loads.filter(l => l._1 != w or l._2 > t)),
  }

  // The page reloads itself (Ctrl+R, or a reload after a crash): a new page
  // with the same URL token. The manager hears "did-start-navigation".
  action rendererReload(w: int): bool = all {
    windows.get(w) == WinOpen,
    pageTok.get(w) != 0,
    token < MAX_TOKEN,
    pageTok' = pageTok,
    pageAlive' = pageAlive.set(w, true),
    pageAcked' = pageAcked.set(w, false),
    inflight' = inflight,
    hearNavigation(w, pageTok.get(w), loads),
  }

  // The manager's reaction to "did-start-navigation" (w, t). Only the
  // tracked window's navigations count. A token newer than `started` is one
  // of its own loads starting. Anything else is a navigation it did not
  // start: back to Loading, and reload with a new token (a load request,
  // added to `pending`).
  action hearNavigation(w: int, t: int, pending: Set[(int, int)]): bool = {
    val tracked = trackedWin(phase) == w and NAVIGATION_RESETS_READY
    val own = t > started and t <= token
    val reissue = tracked and not(own) and RELOAD_REISSUES_TOKEN
    // Without DEFER_RELOAD the reload starts inside the event and fails at
    // once; with HANDLE_LOAD_FAILURE that failure schedules a retry with the
    // next token.
    val failedRetry = reissue and not(DEFER_RELOAD) and HANDLE_LOAD_FAILURE
    all {
      phase' = if (tracked and not(own)) loadingOf(phase) else phase,
      started' = if (tracked and own) t else started,
      token' = if (failedRetry) token + 2 else if (reissue) token + 1 else token,
      failures' = failures,
      lastRetryDelay' = lastRetryDelay,
      runReports' = runReports,
      loads' = pending,
      deferred' =
        if (reissue and DEFER_RELOAD) deferred.union(Set((w, token + 1)))
        else if (failedRetry) deferred.union(Set((w, token + 2)))
        else deferred,
      reissued' = (reissued or reissue),
      windows' = windows,
      ipcListeners' = ipcListeners,
      nextId' = nextId,
      sentWhileLoading' = sentWhileLoading,
      failure' = failure,
      repeatedReport' = repeatedReport,
      outcomes' = outcomes,
      reported' = reported,
    }
  }

  // The renderer of w's page crashes. The manager hears
  // "render-process-gone": the tracked window goes back to Loading and its
  // token is invalidated.
  action crash(w: int): bool = all {
    windows.get(w) == WinOpen,
    pageAlive.get(w),
    token < MAX_TOKEN,
    pageTok' = pageTok,
    pageAlive' = pageAlive.set(w, false),
    pageAcked' = pageAcked.set(w, false),
    loads' = loads,
    inflight' = inflight,
    deferred' = deferred,
    reissued' = reissued,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
    val tracked = trackedWin(phase) == w and NAVIGATION_RESETS_READY
    all {
      phase' = if (tracked) loadingOf(phase) else phase,
      token' = if (tracked and RELOAD_REISSUES_TOKEN) token + 1 else token,
      started' = if (tracked and RELOAD_REISSUES_TOKEN and CRASH_INVALIDATES_STARTED) token else started,
      failures' = failures,
      lastRetryDelay' = lastRetryDelay,
      runReports' = runReports,
    }
  }

  // A scheduled reload's timer fires: the manager loads the page only if w
  // is still tracked and t is still the token it waits for.
  action reloadDue(w: int, t: int): bool = all {
    deferred.contains((w, t)),
    pageTok' = pageTok,
    pageAlive' = pageAlive,
    pageAcked' = pageAcked,
    inflight' = inflight,
    reissued' = reissued,
    keepTokens,
    phase' = phase,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
    val due = trackedWin(phase) == w and t == token
    all {
      loads' = if (due) loads.union(Set((w, t))) else loads,
      deferred' = deferred.exclude(Set((w, t))),
    }
  }

  // A pending load (w, t) fails (ERR_FAILED, a missing file, ...). With
  // HANDLE_LOAD_FAILURE, a failure of the tracked window's current token
  // schedules a retry with the next token.
  action loadFails(w: int, t: int): bool = all {
    loads.contains((w, t)),
    windows.get(w) == WinOpen,
    loads' = loads.exclude(Set((w, t))),
    pageTok' = pageTok,
    pageAlive' = pageAlive,
    pageAcked' = pageAcked,
    inflight' = inflight,
    started' = started,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
    val retry = HANDLE_LOAD_FAILURE and trackedWin(phase) == w and t == token
    all {
      phase' = if (retry) loadingOf(phase) else phase,
      token' = if (retry) token + 1 else token,
      failures' = if (retry) failures + 1 else failures,
      lastRetryDelay' =
        if (not(retry)) lastRetryDelay
        else if (BACKOFF_RETRIES) backoff(failures + 1)
        else RETRY_BASE_MS,
      runReports' = if (retry and failures == 0 and REPORT_LOAD_FAILURE) runReports + 1 else runReports,
      deferred' = if (retry) deferred.union(Set((w, token + 1))) else deferred,
      reissued' = (reissued or retry),
    }
  }

  // The live page of w finishes its WebGPU init and sends its ack with its
  // URL token. The ack is in flight until a listener hears it.
  action pageAck(w: int): bool = all {
    windows.get(w) == WinOpen,
    pageAlive.get(w),
    not(pageAcked.get(w)),
    pageTok' = pageTok,
    pageAlive' = pageAlive,
    pageAcked' = pageAcked.set(w, true),
    loads' = loads,
    inflight' = inflight.union(Set((w, pageTok.get(w)))),
    deferred' = deferred,
    reissued' = reissued,
    keepTokens,
    phase' = phase,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
  }

  pure def readyPhase(p: Phase, w: int, matches: bool): Phase = match p {
    | Closed => p
    | Loading(x) => if (x == w and matches) Ready(x) else p
    | Ready(_) => p
    | Closing(_) => p
  }

  // A registered listener hears the ack (w, t). It counts when the tracked
  // window is alive and, with ACK_CHECKS_TOKEN, when t is the expected token.
  action hearAck(w: int, t: int): bool = all {
    inflight.contains((w, t)),
    ipcListeners.size() > 0,
    pageTok' = pageTok,
    pageAlive' = pageAlive,
    pageAcked' = pageAcked,
    loads' = loads,
    inflight' = inflight.exclude(Set((w, t))),
    deferred' = deferred,
    reissued' = reissued,
    token' = token,
    started' = started,
    lastRetryDelay' = lastRetryDelay,
    // An ack that makes the phase Ready ends the failure run.
    val acked = isReady(readyPhase(phase, w, isOpen and (t == token or not(ACK_CHECKS_TOKEN))))
    all {
      failures' = if (acked) 0 else failures,
      runReports' = if (acked) 0 else runReports,
    },
    phase' = readyPhase(phase, w, isOpen and (t == token or not(ACK_CHECKS_TOKEN))),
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

  // updateSize: an open window reloads its page with a new token.
  action updateSize = all {
    isOpen,
    token < MAX_TOKEN,
    pageTok' = pageTok,
    pageAlive' = pageAlive,
    pageAcked' = pageAcked,
    loads' = loads.union(Set((trackedWin(phase), token + 1))),
    inflight' = inflight,
    deferred' = deferred,
    reissued' = reissued,
    token' = token + 1,
    started' = started,
    failures' = 0,
    lastRetryDelay' = lastRetryDelay,
    runReports' = 0,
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

  // The tracked window's current page is live and has acked.
  val trackedPageAcked: bool =
    pageAlive.get(trackedWin(phase)) and pageAcked.get(trackedWin(phase))

  // sendFrame: only an open, Ready window receives a frame.
  action sendFrame = all {
    isOpen,
    isReady(phase),
    sentWhileLoading' = (sentWhileLoading or not(trackedPageAcked)),
    failure' = failure,
    repeatedReport' = repeatedReport,
    outcomes' = outcomes,
    reported' = reported,
    phase' = phase,
    windows' = windows,
    ipcListeners' = ipcListeners,
    keepPages,
    keepTokens,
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
      keepPages,
      keepTokens,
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
      all { loads != Set(), { nondet l = loads.oneOf() navigate(l._1, l._2) } },
      all { windows.keys().contains(w), rendererReload(w) },
      all { windows.keys().contains(w), crash(w) },
      all { windows.keys().contains(w), pageAck(w) },
      all { inflight != Set(), { nondet a = inflight.oneOf() hearAck(a._1, a._2) } },
      all { deferred != Set(), { nondet d = deferred.oneOf() reloadDue(d._1, d._2) } },
      all { loads != Set(), { nondet l = loads.oneOf() loadFails(l._1, l._2) } },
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

  // sendFrame() never delivers to a page that is (re)loading (#280) or has
  // not acked yet (#291).
  val noSendWhileReloading: bool = not(sentWhileLoading)

  // Ready means the tracked window's current page is alive and acked: not an
  // old page's ack, not a page that reloaded or crashed since (#291).
  val readyMeansAcked: bool = (isReady(phase) and isOpen) implies trackedPageAcked

  pure def isLoading(p: Phase): bool = match p {
    | Closed => false
    | Loading(_) => true
    | Ready(_) => false
    | Closing(_) => false
  }

  // An open Loading window whose renderer is alive always has a way back to
  // Ready: a load or a scheduled reload of the current token is pending, or
  // the page with that token is up and its ack is still to come (#291
  // review). A crashed page waits for a reload, which `rendererReload`
  // models; it is exempt here.
  val canRecover: bool = {
    val w = trackedWin(phase)
    (isLoading(phase) and isOpen and pageAlive.get(w)) implies (
      loads.contains((w, token))
        or deferred.contains((w, token))
        or (pageTok.get(w) == token and (not(pageAcked.get(w)) or inflight.contains((w, token))))
    )
  }

  // A run of failed loads is reported exactly once: once while it lasts,
  // never before it starts (re-review of #317).
  val failureRunReportedOnce: bool = runReports == (if (failures > 0) 1 else 0)

  // Retries after failed loads back off and never wait longer than 5 s.
  val retryBacksOff: bool =
    failures > 0 implies (lastRetryDelay == backoff(failures) and lastRetryDelay <= RETRY_MAX_MS)

  // Witness (violated on purpose on `correct`): runs of 4+ consecutive
  // failed loads are explored, so `canRecover` and the two checks above hold
  // on traces where loads keep failing.
  val failuresStayShort: bool = failures < 4

  // Witness (violated on purpose on `correct`): after a reload the manager
  // did not start, or a failed load, the preview does get back to Ready.
  val neverRecoversAfterReissue: bool = not(reissued and isReady(phase) and isOpen)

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
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugReloadKeepsReady {
  import preview_manager(RESET_READY_ON_RELOAD = false, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugClosedIgnoresIdentity {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = false, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugClosedKeepsListener {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = false, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugOpenSkipsListener {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = false, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugReportEveryFailure {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = false, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugResultIgnoresWindow {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = false, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugReopenKeepsFailure {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = false, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugAckIgnoresToken {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = false, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugNavigationKeepsReady {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = false, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugReloadKeepsToken {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = false, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module preFix291 {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = false, NAVIGATION_RESETS_READY = false, RELOAD_REISSUES_TOKEN = false, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugReloadInsideNavigation {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = false, HANDLE_LOAD_FAILURE = false, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugIgnoresLoadFailure {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = false, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugCrashKeepsStarted {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = false, BACKOFF_RETRIES = true, REPORT_LOAD_FAILURE = true).*
}

module bugRetryForeverSilently {
  import preview_manager(RESET_READY_ON_RELOAD = true, CLOSED_CHECKS_IDENTITY = true, CLOSED_REMOVES_LISTENER = true, OPEN_REGISTERS_LISTENER = true, DEDUPE_FAILURES = true, RESULTS_CHECK_WINDOW = true, OPEN_RESETS_FAILURE = true, ACK_CHECKS_TOKEN = true, NAVIGATION_RESETS_READY = true, RELOAD_REISSUES_TOKEN = true, DEFER_RELOAD = true, HANDLE_LOAD_FAILURE = true, CRASH_INVALIDATES_STARTED = true, BACKOFF_RETRIES = false, REPORT_LOAD_FAILURE = false).*
}
