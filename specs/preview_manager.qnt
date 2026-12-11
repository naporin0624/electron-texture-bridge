// Model of packages/renderer/src/preview-manager.ts
//
// Electron facts the model relies on:
// - BrowserWindow.close() is asynchronous: the window reports
//   isDestroyed() === true right away, but its "closed" event fires on a
//   later tick.
// - The user can close the preview window themselves (title-bar button).
//
// The manager keeps one `win` reference and one `previewReadyListener`
// reference, and installs a "closed" handler per window that clears both.
module preview_manager {
  type WinState = Open | Closing | Closed

  // ---- implementation state ----
  var win: int // PreviewManager.win (0 = null)
  var listenerRef: int // window that previewReadyListener belongs to (0 = null)

  // ---- environment state ----
  var windows: int -> WinState // every BrowserWindow ever created
  var ipcListeners: Set[int] // "preview-ready" listeners on ipcMain, by window
  var nextId: int

  pure val MAX_WINDOWS = 4

  val isOpen: bool = win != 0 and windows.get(win) == Open

  action init = all {
    win' = 0,
    listenerRef' = 0,
    windows' = Map(),
    ipcListeners' = Set(),
    nextId' = 1,
  }

  // open(): `if (this.isOpen) return;`, create a window, overwrite
  // previewReadyListener (the previous one is NOT removed), register it.
  action open = all {
    not(isOpen),
    nextId <= MAX_WINDOWS,
    win' = nextId,
    listenerRef' = nextId,
    windows' = windows.put(nextId, Open),
    ipcListeners' = ipcListeners.union(Set(nextId)),
    nextId' = nextId + 1,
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
  }

  // dispose(): removePreviewReadyListener(); close();
  action dispose = all {
    win' = 0,
    listenerRef' = 0,
    ipcListeners' = ipcListeners.exclude(Set(listenerRef)),
    windows' = if (isOpen) windows.set(win, Closing) else windows,
    nextId' = nextId,
  }

  // The user closes window w directly.
  action userClose(w: int): bool = all {
    windows.get(w) == Open,
    windows' = windows.set(w, Closing),
    win' = win,
    listenerRef' = listenerRef,
    ipcListeners' = ipcListeners,
    nextId' = nextId,
  }

  // Electron fires "closed" for w. The handler registered for w runs
  //   this.win = null; this.ready = false; this.removePreviewReadyListener();
  // without checking that `this.win` is still w.
  action closedEvent(w: int): bool = all {
    windows.get(w) == Closing,
    windows' = windows.set(w, Closed),
    win' = 0,
    listenerRef' = 0,
    ipcListeners' = ipcListeners.exclude(Set(listenerRef)),
    nextId' = nextId,
  }

  action step = {
    nondet w = 1.to(MAX_WINDOWS).oneOf()
    any {
      open,
      close,
      dispose,
      all { windows.keys().contains(w), userClose(w) },
      all { windows.keys().contains(w), closedEvent(w) },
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

  // At most one "preview-ready" listener is registered at a time.
  val singleListener: bool = ipcListeners.size() <= 1
}
