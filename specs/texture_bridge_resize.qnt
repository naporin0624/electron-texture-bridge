// Model of TextureBridgeImpl.resize() / dispose() and the native preview tap
// in packages/renderer/src/bridge.ts.
//
// Native facts the model relies on (packages/native/src/lib.rs):
// - TextureSender.stop() drops the native sender, and with it the preview tap.
// - Every later send()/setPreview() on a stopped sender throws
//   "TextureSender has been stopped".
// - The TextureSender constructor can throw (Spout name collision, device
//   failure); the model lets it fail nondeterministically.
module texture_bridge_resize {
  type State = {
    disposed: bool,
    senderStopped: bool, // this.sender.isStopped()
    senderHasTap: bool, // the native tap is installed on this.sender
    appliedPreview: bool, // this.appliedPreview !== null
    previewEntries: int, // this.previewEntries.size
    errorsPerFrame: bool, // the last paint emitted "error"
  }

  var s: State

  action init = all {
    s' = {
      disposed: false,
      senderStopped: false,
      senderHasTap: false,
      appliedPreview: false,
      previewEntries: 0,
      errorsPerFrame: false,
    },
  }

  // applyPreviewTap(): skipped when wanted === applied.
  pure def applyTap(st: State): State =
    if (st.disposed) st
    else {
      val wanted = st.previewEntries > 0
      if (wanted == st.appliedPreview) st
      else if (not(wanted)) { ...st, appliedPreview: false, senderHasTap: false }
      else if (st.senderStopped) { ...st, appliedPreview: false } // setPreview threw
      else { ...st, appliedPreview: true, senderHasTap: true }
    }

  // forwardPreviewFrames(...)
  action addPreview = all {
    not(s.disposed),
    s.previewEntries < 2,
    s' = applyTap({ ...s, previewEntries: s.previewEntries + 1 }),
  }

  // forward.dispose()
  action removePreview = all {
    s.previewEntries > 0,
    s' = applyTap({ ...s, previewEntries: s.previewEntries - 1 }),
  }

  // A fresh sender (tap re-installed through reapplyPreviewTap).
  pure def freshSender(st: State): State =
    applyTap({ ...st, senderStopped: false, senderHasTap: false, appliedPreview: false })

  // dispose(): the sender is stopped and the tap detached.
  pure def disposeState(st: State): State =
    { ...st, disposed: true, senderStopped: true, senderHasTap: false, appliedPreview: false }

  // resize(): stop the old sender, build a new one; on failure rebuild one
  // with the previous size; if that throws too, the bridge disposes itself
  // (#116) and the AggregateError escapes.
  action resize = all {
    not(s.disposed),
    nondet newOk = Set(true, false).oneOf()
    nondet fallbackOk = Set(true, false).oneOf()
    val stopped = { ...s, senderStopped: true, senderHasTap: false }
    s' =
      if (newOk) freshSender(stopped)
      else if (fallbackOk) freshSender(stopped)
      else disposeState(stopped), // createSender(prev) threw too
  }

  // handlePaint(): sendTextureFromPaintEvent throws on a stopped sender and
  // the bridge emits "error".
  action paint = all {
    not(s.disposed),
    s' = { ...s, errorsPerFrame: s.senderStopped },
  }

  action dispose = all {
    not(s.disposed),
    s' = disposeState(s),
  }

  action step = any { addPreview, removePreview, resize, paint, dispose }

  // ---- invariants ----

  // A live bridge always owns a live sender.
  val liveBridgeHasLiveSender: bool = s.disposed or not(s.senderStopped)

  // appliedPreview describes the sender actually in use.
  val appliedMatchesSender: bool = s.appliedPreview == s.senderHasTap

  // A live bridge does not fail every paint.
  val paintsDoNotFail: bool = not(s.errorsPerFrame)
}
