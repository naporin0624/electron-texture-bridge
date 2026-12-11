// Model of packages/renderer/src/preview-manager.ts
//
// Electron facts the model relies on:
// - BrowserWindow.close() is asynchronous: the window reports
//   isDestroyed() === true right away, but its "closed" event fires on a
//   later tick.
// - The user can close the preview window themselves (title-bar button).
//
// The manager keeps one `win` reference and one `previewReadyListener`
// reference. Each window gets its own "preview-ready" listener and a
// "closed" handler that removes that listener and clears `win` only while
// it still points at that window (#114).
//
// `ready` is set by the tracked window's "preview-ready" ack and gates
// sendFrame(). updateSize() reloads the page with loadFile(), so the page is
// "loading" again until it acks; frames sent in that window go to a page that
// is not ready to receive them (#280).
//
// Run with a main module:
//   pnpm exec quint run specs/preview_manager.qnt --main=correct --invariant=<inv>
//   pnpm exec quint run specs/preview_manager.qnt --main=bugReloadKeepsReady --invariant=noSendWhileReloading  # violated
module preview_manager {
  // updateSize() resets `ready` until the reloaded page acks again.
  // False reproduces main before the fix.
  const RESET_READY_ON_RELOAD: bool

  type WinState = Open | Closing | Closed

  // ---- implementation state ----
  var win: int // PreviewManager.win (0 = null)
  var listenerRef: int // window that previewReadyListener belongs to (0 = null)
  var ready: bool // PreviewManager.ready

  // ---- environment state ----
  var windows: int -> WinState // every BrowserWindow ever created
  var ipcListeners: Set[int] // "preview-ready" listeners on ipcMain, by window
  var nextId: int
  var loading: Set[int] // windows whose page is (re)loading and has not acked yet

  // ---- ghost ----
  var sentWhileLoading: bool // sendFrame() reached a page that had not acked

  pure val MAX_WINDOWS = 4

  val isOpen: bool = win != 0 and windows.get(win) == Open

  action init = all {
    win' = 0,
    listenerRef' = 0,
    windows' = Map(),
    ipcListeners' = Set(),
    nextId' = 1,
    ready' = false,
    loading' = Set(),
    sentWhileLoading' = false,
  }

  // open(): `if (this.isOpen) return;`, create a window and register its
  // own listener. A listener of a window still closing is removed later by
  // that window's "closed" handler.
  action open = all {
    not(isOpen),
    nextId <= MAX_WINDOWS,
    win' = nextId,
    listenerRef' = nextId,
    windows' = windows.put(nextId, Open),
    ipcListeners' = ipcListeners.union(Set(nextId)),
    nextId' = nextId + 1,
    ready' = false,
    loading' = loading.union(Set(nextId)),
    sentWhileLoading' = sentWhileLoading,
  }

  // close(): win.close(); this.win = null — the listener is left for the
  // "closed" handler to remove.
  action close = all {
    isOpen,
    win' = 0,
    windows' = windows.set(win, Closing),
    listenerRef' = listenerRef,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    ready' = false,
    loading' = loading,
    sentWhileLoading' = sentWhileLoading,
  }

  // dispose(): removePreviewReadyListener(); close();
  // close() returns early when the window is already destroyed, so `win`
  // is only cleared when it was open.
  action dispose = all {
    win' = if (isOpen) 0 else win,
    listenerRef' = 0,
    ipcListeners' = ipcListeners.exclude(Set(listenerRef)),
    windows' = if (isOpen) windows.set(win, Closing) else windows,
    nextId' = nextId,
    ready' = if (isOpen) false else ready,
    loading' = loading,
    sentWhileLoading' = sentWhileLoading,
  }

  // The user closes window w directly.
  action userClose(w: int): bool = all {
    windows.get(w) == Open,
    windows' = windows.set(w, Closing),
    win' = win,
    listenerRef' = listenerRef,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    ready' = ready,
    loading' = loading,
    sentWhileLoading' = sentWhileLoading,
  }

  // Electron fires "closed" for w. handleWindowClosed(w, listener_w) removes
  // w's own listener and clears win / previewReadyListener only when they
  // still belong to w.
  action closedEvent(w: int): bool = all {
    windows.get(w) == Closing,
    windows' = windows.set(w, Closed),
    win' = if (win == w) 0 else win,
    listenerRef' = if (listenerRef == w) 0 else listenerRef,
    ipcListeners' = ipcListeners.exclude(Set(w)),
    nextId' = nextId,
    ready' = if (win == w) false else ready,
    loading' = loading.exclude(Set(w)),
    sentWhileLoading' = sentWhileLoading,
  }

  // The page of window w acks "preview-ready". handlePreviewReady sets
  // `ready` only for the tracked, not-destroyed window.
  action previewReady(w: int): bool = all {
    loading.contains(w),
    windows.get(w) == Open,
    ipcListeners.contains(w),
    loading' = loading.exclude(Set(w)),
    ready' = if (win == w) true else ready,
    win' = win,
    listenerRef' = listenerRef,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
  }

  // updateSize(): loadFile() again on the tracked window.
  action updateSize = all {
    isOpen,
    loading' = loading.union(Set(win)),
    ready' = if (RESET_READY_ON_RELOAD) false else ready,
    win' = win,
    listenerRef' = listenerRef,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    sentWhileLoading' = sentWhileLoading,
  }

  // sendFrame(): `if (!win || win.isDestroyed() || !this.ready) return;`
  action sendFrame = all {
    isOpen,
    ready,
    sentWhileLoading' = (sentWhileLoading or loading.contains(win)),
    win' = win,
    listenerRef' = listenerRef,
    windows' = windows,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
    ready' = ready,
    loading' = loading,
  }

  action step = {
    nondet w = 1.to(MAX_WINDOWS).oneOf()
    any {
      open,
      close,
      dispose,
      all { windows.keys().contains(w), userClose(w) },
      all { windows.keys().contains(w), closedEvent(w) },
      all { windows.keys().contains(w), previewReady(w) },
      updateSize,
      sendFrame,
    }
  }

  // ---- invariants ----

  // Every open preview window is the one the manager tracks; otherwise
  // dispose() cannot close it and sendFrame() stops feeding it.
  val noOrphanWindow: bool =
    windows.keys().forall(w => windows.get(w) == Open implies win == w)

  // A "preview-ready" listener never outlives its window.
  val noLeakedListener: bool =
    ipcListeners.forall(w => windows.get(w) != Closed)

  // The tracked open window has its own "preview-ready" listener registered,
  // and previewReadyListener points at it. (Between close() and the old
  // window's "closed" event the old listener is still registered too; it is
  // called redundantly for the new window's ready event, which is
  // idempotent, until "closed" removes it.)
  val trackedListener: bool =
    isOpen implies (listenerRef == win and ipcListeners.contains(win))

  // sendFrame() never delivers to a page that is (re)loading.
  val noSendWhileReloading: bool = not(sentWhileLoading)
}

module correct {
  import preview_manager(RESET_READY_ON_RELOAD = true).*
}

module bugReloadKeepsReady {
  import preview_manager(RESET_READY_ON_RELOAD = false).*
}
