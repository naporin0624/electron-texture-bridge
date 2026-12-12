// Model of the sender frame source plugin's lifecycle:
// packages/renderer/src/frame-source/{sender,shared-receiver,sender-connection}.ts
//
// Two state machines, each a pure reducer whose edges are the TS
// `defineTransition`s (one `pure def` per edge, same name):
//
//   plugin:          SourcePhase = Open | Disposed      (sender-source-lifecycle.ts)
//   shared receiver: ReceiverPhase = Idle | Receiving(connections) | Stopped(connections) | Released
//   connection:      ConnectionPhase = Pending | Attached | Detached
//
// The plugin machine's `open.receivers` map is the `registry` field below;
// its register / forget rows are folded into `acquire` (including
// registerWhileOpen's taken-key branch, reached when the receiver factory re-enters connect
// for the same key, #292) and the `Forget`
// effect, and only the connect / dispose edges are modelled as a reducer
// (`reduceSource`). Its events carry the machine name (SourceConnect /
// SourceDispose), because `Dispose` is already a connection event.
//
// TS event / effect kinds are scoped per machine; Quint constructors are
// module-global, so the two `fps` / `error` events carry the machine name
// (ReceiverFps / ConnectionFps, ...), and so does the receiver's `stopped`
// event (ReceiverStopped), which would clash with the Stopped phase. Every
// other constructor is the TS kind in PascalCase ("sever-connection" →
// SeverConnection, "forward-failed" → ForwardFailed).
//
// The drivers (`dispatch` in SharedReceiver / SenderConnection) run effects
// in order, and an effect may dispatch a follow-up event into either
// machine before the next effect runs (depth first). That is modelled as a
// work stack drained inside each environment action: JS is single-threaded,
// so one public call (connect, dispose, an emitted fps) runs to completion
// before the next.
//
// Effects are recorded as ghost state (starts, disposals, deliveries).
// A user callback can re-enter: `emit` lets the first onFps / onError
// callback dispose `victim` mid-broadcast. `forwardFrames` may throw (an
// injected receiver): the driver dispatches `forward-failed`, then `connect`
// rethrows and must leave no trace (a receiver it created is released).
// The real receiver's circuit breaker stops it by itself and emits a
// `ReceiverStoppedError` (`receiverStopsItself`); the ghost `running` flag
// is what the receiver really does, independent of the modelled phase. The
// first onError of that stop broadcast may re-enter plugin.connect for the
// same key while the breaker's emit is still on the stack (#176).
//
// The bool consts switch one behaviour each to a known-bad variant, so each
// invariant is checked in both directions (Genovese style):
//
//   invariant                    | correct | bug module
//   -----------------------------+---------+-------------------------
//   noReceiverLeak               | holds   | bugKeepsEmptyReceiver
//   oneReceiverPerKey            | holds   | bugKeyMergesDefault
//   noStartWhileRunning          | holds   | bugStartOnEveryAttach
//   reattachRestarts             | holds   | bugNoRestartAfterStop
//   eventsReachOnlyAttached      | holds   | bugDeliversToDetached
//   staleDisposeHarmless         | holds   | bugDisposeIgnoresPhase
//   nothingLiveAfterPluginDispose| holds   | bugNoSeverOnRelease
//   noReceiverAfterPluginDispose | holds   | bugConnectAfterDispose
//   noOrphanReceiver             | holds   | bugRegisterOverwrites (#292)
//   noReceiverLeak (forward throws)| holds  | bugAdmitBeforeForward
//   noReceiverLeak (first forward throws)| holds | bugKeepIdleAfterFailedForward
//   reattachRestarts (re-entrant reconnect during the stop broadcast)
//                                | holds   | bugEffectsBeforeAssign
//   noReceiverLeak (onError disposes the last connection mid-broadcast)
//                                | holds   | bugEffectsBeforeAssign
//   noUnmatchedPair              | holds   | (none: totality check)
//   drained                      | holds   | (none: MAX_WORK sanity)
//   neverRestartedByReentry      | VIOLATED on correct (by design, not a bug): reachability witness
//                                |         | that a re-entrant reconnect is restarted by restartOnAttach
//   neverFactoryReentered        | VIOLATED on correct (by design, not a bug): reachability witness
//                                |         | that a receiver factory re-entered connect for its key (#292)
//
// Holds (expect "[ok] No violation found"):
//   for inv in noReceiverLeak oneReceiverPerKey noStartWhileRunning reattachRestarts \
//     eventsReachOnlyAttached staleDisposeHarmless nothingLiveAfterPluginDispose \
//     noReceiverAfterPluginDispose noOrphanReceiver noUnmatchedPair drained; do
//     pnpm exec quint run specs/frame_source_sender.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugKeepsEmptyReceiver --invariant=noReceiverLeak --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugKeyMergesDefault --invariant=oneReceiverPerKey --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugStartOnEveryAttach --invariant=noStartWhileRunning --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugNoRestartAfterStop --invariant=reattachRestarts --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugDeliversToDetached --invariant=eventsReachOnlyAttached --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugDisposeIgnoresPhase --invariant=staleDisposeHarmless --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugNoSeverOnRelease --invariant=nothingLiveAfterPluginDispose --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugConnectAfterDispose --invariant=noReceiverAfterPluginDispose --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugAdmitBeforeForward --invariant=noReceiverLeak --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugKeepIdleAfterFailedForward --invariant=noReceiverLeak --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugEffectsBeforeAssign --invariant=reattachRestarts --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugEffectsBeforeAssign --invariant=noReceiverLeak --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=bugRegisterOverwrites --invariant=noOrphanReceiver --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=correct --invariant=neverRestartedByReentry --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_sender.qnt --main=correct --invariant=neverFactoryReentered --max-steps=12 --max-samples=30000 --seed=1
module frame_source_sender {
  // joinWhileReceiving also starts the receiver. Correct: false.
  const START_ON_EVERY_ATTACH: bool
  // The registry key folds an omitted flipY into `true`. Correct: false.
  const KEY_MERGES_DEFAULT: bool
  // leaveWhileReceiving releases the receiver when its last connection leaves. Correct: true.
  const RELEASE_ON_LAST_DETACH: bool
  // releaseReceiving severs every connection. Correct: true.
  const SEVER_ON_RELEASE: bool
  // A detached connection still notifies on fps / error. Correct: false.
  const DELIVER_TO_DETACHED: bool
  // A detached connection's dispose behaves like an attached one. Correct: false.
  const DISPOSE_IGNORES_PHASE: bool
  // attach admits the connection before forwardFrames runs (the first
  // reducer draft); a throwing forwardFrames then strands it. Correct: false.
  const ADMIT_BEFORE_FORWARD: bool
  // The receiver learns that it stopped itself (the Stopped phase), and the
  // next admit restarts it. False is the reviewed regression: the stop is
  // only an error, the phase stays Receiving, and a reconnect joins a
  // receiver that never runs again. Correct: true.
  const RESTART_AFTER_STOP: bool
  // A failed first forward releases the idle receiver it was made for.
  // False leaves the idle entry (and its receiver) behind. Correct: true.
  const RELEASE_IDLE_ON_FAILED_FORWARD: bool
  // SharedReceiver.dispatch broadcasts the stop (stopWhileReceiving's
  // deliver-error effects) before it assigns Stopped. Two paths break:
  // - reattachRestarts: an onError callback that re-enters plugin.connect for
  //   the same key reduces against Receiving, joins without a restart, and the
  //   late assignment drops it from the connection set.
  // - noReceiverLeak (no re-entry needed): an onError callback that disposes
  //   the last connection releases the receiver mid-broadcast, then the late
  //   assignment overwrites Released with Stopped and the receiver leaks.
  // Correct: false (assign first, then run effects).
  const EFFECTS_BEFORE_ASSIGN: bool
  // A disposed plugin refuses connect (refuseConnectWhenDisposed) and a
  // second dispose does nothing. False is the behaviour before #251: the
  // plugin has no phase, so a connect after dispose builds a fresh receiver
  // that nothing ever releases. Correct: true.
  const REFUSE_CONNECT_AFTER_DISPOSE: bool
  // The receiver factory may re-enter plugin.connect for the same key, so a
  // receiver is registered by the inner connect before the outer one
  // registers its own (#292). True: registerWhileOpen releases the
  // newcomer and uses the registered receiver. False is the behaviour before
  // #292: the outer register overwrites the entry and the inner receiver is
  // unreachable from the registry (plugin dispose never releases it).
  const REGISTER_REUSES_EXISTING: bool

  pure val NONE = -1
  pure val MAX_CONNECTIONS = 4
  pure val MAX_WORK = 40

  // FrameSourceConnectOptions.flipY, as sender.ts's FlipYChoice
  type FlipYChoice = Explicit(bool) | PlatformDefault
  pure val CHOICES = Set(Explicit(true), Explicit(false), PlatformDefault)

  // ---- the two machines (names match the TS unions) ----

  type ReceiverPhase = Idle | Receiving(Set[int]) | Stopped(Set[int]) | Released
  type ReceiverEvent =
    | Attach(int)
    | Admit(int)
    | ForwardFailed
    | Detach(int)
    | Release
    | ReceiverFps
    | ReceiverError
    | ReceiverStopped
  type ReceiverEffect =
    | Forward(int)
    | HandForward(int)
    | Start
    | SeverConnection(int)
    | DisposeReceiver
    | Forget
    | DeliverFps(int)
    | DeliverError(int)
  type ReceiverStep = { next: ReceiverPhase, effects: List[ReceiverEffect], edge: str }

  type ConnectionPhase = Pending | Attached | Detached
  type ConnectionEvent = Forwarded | Dispose | Sever | ConnectionFps | ConnectionError
  type ConnectionEffect = DisposeForward | Leave | NotifyFps | NotifyError
  type ConnectionStep = { next: ConnectionPhase, effects: List[ConnectionEffect], edge: str }

  // ---- receiver transitions (shared-receiver.ts RECEIVER_TRANSITIONS) ----

  pure def stay(p: ReceiverPhase, edge: str): ReceiverStep = { next: p, effects: List(), edge: edge }

  pure def forwardWhenIdle(c: int): ReceiverStep =
    if (ADMIT_BEFORE_FORWARD) { next: Receiving(Set(c)), effects: [Forward(c), Start], edge: "forwardWhenIdle" }
    else { next: Idle, effects: [Forward(c)], edge: "forwardWhenIdle" }

  pure def forwardWhileReceiving(conns: Set[int], c: int): ReceiverStep =
    if (ADMIT_BEFORE_FORWARD) { next: Receiving(conns.union(Set(c))), effects: [Forward(c)], edge: "forwardWhileReceiving" }
    else { next: Receiving(conns), effects: [Forward(c)], edge: "forwardWhileReceiving" }

  pure def forwardWhileStopped(conns: Set[int], c: int): ReceiverStep =
    if (ADMIT_BEFORE_FORWARD) { next: Stopped(conns.union(Set(c))), effects: [Forward(c)], edge: "forwardWhileStopped" }
    else { next: Stopped(conns), effects: [Forward(c)], edge: "forwardWhileStopped" }

  pure def refuseWhenReleased(c: int): ReceiverStep =
    { next: Released, effects: [SeverConnection(c)], edge: "refuseWhenReleased" }

  pure def startOnFirstAttach(c: int): ReceiverStep =
    { next: Receiving(Set(c)), effects: [HandForward(c), Start], edge: "startOnFirstAttach" }

  pure def joinWhileReceiving(conns: Set[int], c: int): ReceiverStep = {
    next: Receiving(conns.union(Set(c))),
    effects: if (START_ON_EVERY_ATTACH) [HandForward(c), Start] else [HandForward(c)],
    edge: "joinWhileReceiving",
  }

  // A stopped receiver starts again once the reconnecting forward exists.
  pure def restartOnAttach(conns: Set[int], c: int): ReceiverStep =
    { next: Receiving(conns.union(Set(c))), effects: [HandForward(c), Start], edge: "restartOnAttach" }

  pure def refuseAfterRelease(c: int): ReceiverStep =
    { next: Released, effects: [HandForward(c), SeverConnection(c)], edge: "refuseAfterRelease" }

  pure def leaveWhileReceiving(conns: Set[int], c: int): ReceiverStep = {
    val remaining = conns.exclude(Set(c))
    if (remaining.size() > 0 or not(RELEASE_ON_LAST_DETACH))
      { next: Receiving(remaining), effects: List(), edge: "leaveWhileReceiving" }
    else
      { next: Released, effects: [DisposeReceiver, Forget], edge: "leaveWhileReceiving" }
  }

  pure def leaveWhileStopped(conns: Set[int], c: int): ReceiverStep = {
    val remaining = conns.exclude(Set(c))
    if (remaining.size() > 0 or not(RELEASE_ON_LAST_DETACH))
      { next: Stopped(remaining), effects: List(), edge: "leaveWhileStopped" }
    else
      { next: Released, effects: [DisposeReceiver, Forget], edge: "leaveWhileStopped" }
  }

  // The first forward threw: nobody holds the idle receiver, so drop it.
  pure def releaseIdleOnFailedForward: ReceiverStep =
    if (RELEASE_IDLE_ON_FAILED_FORWARD) { next: Released, effects: [DisposeReceiver, Forget], edge: "releaseIdleOnFailedForward" }
    else stay(Idle, "releaseIdleOnFailedForward")

  pure def releaseIdle: ReceiverStep =
    { next: Released, effects: [DisposeReceiver, Forget], edge: "releaseIdle" }

  pure def toList(s: Set[int]): List[int] = s.fold(List(), (acc, x) => acc.append(x))

  pure def releaseReceiving(conns: Set[int]): ReceiverStep = {
    val severs = if (SEVER_ON_RELEASE) toList(conns).foldl(List(), (acc, c) => acc.append(SeverConnection(c))) else List()
    { next: Released, effects: severs.concat([DisposeReceiver, Forget]), edge: "releaseReceiving" }
  }

  pure def releaseStopped(conns: Set[int]): ReceiverStep =
    { ...releaseReceiving(conns), edge: "releaseStopped" }

  pure def fpsDeliveries(conns: Set[int]): List[ReceiverEffect] =
    toList(conns).foldl(List(), (acc, c) => acc.append(DeliverFps(c)))

  pure def errorDeliveries(conns: Set[int]): List[ReceiverEffect] =
    toList(conns).foldl(List(), (acc, c) => acc.append(DeliverError(c)))

  pure def broadcastFps(conns: Set[int]): ReceiverStep =
    { next: Receiving(conns), effects: fpsDeliveries(conns), edge: "broadcastFps" }

  pure def broadcastError(conns: Set[int]): ReceiverStep =
    { next: Receiving(conns), effects: errorDeliveries(conns), edge: "broadcastError" }

  // The circuit breaker stopped the receiver: every connection hears the
  // ReceiverStoppedError, and the phase remembers it (bug: it stays Receiving).
  pure def stopWhileReceiving(conns: Set[int]): ReceiverStep =
    if (RESTART_AFTER_STOP) { next: Stopped(conns), effects: errorDeliveries(conns), edge: "stopWhileReceiving" }
    else { ...broadcastError(conns), edge: "stopWhileReceiving" }

  pure def broadcastFpsWhileStopped(conns: Set[int]): ReceiverStep =
    { next: Stopped(conns), effects: fpsDeliveries(conns), edge: "broadcastFpsWhileStopped" }

  pure def broadcastErrorWhileStopped(conns: Set[int]): ReceiverStep =
    { next: Stopped(conns), effects: errorDeliveries(conns), edge: "broadcastErrorWhileStopped" }

  // A late tick error can trip the breaker again before any restart.
  pure def repeatStopWhenStopped(conns: Set[int]): ReceiverStep =
    { next: Stopped(conns), effects: errorDeliveries(conns), edge: "repeatStopWhenStopped" }

  // The routing array as one match on the pair. "unmatched" = the TS
  // reducer throws UnmatchedTransitionError.
  pure def reduceReceiver(p: ReceiverPhase, e: ReceiverEvent): ReceiverStep =
    match p {
      | Idle => match e {
        | Attach(c) => forwardWhenIdle(c)
        | Admit(c) => startOnFirstAttach(c)
        | ForwardFailed => releaseIdleOnFailedForward
        | Detach(_) => stay(p, "ignoreDetachWhenIdle")
        | Release => releaseIdle
        | ReceiverFps => stay(p, "ignoreFpsWhenIdle")
        | ReceiverError => stay(p, "ignoreErrorWhenIdle")
        | ReceiverStopped => stay(p, "ignoreStopWhenIdle")
      }
      | Receiving(conns) => match e {
        | Attach(c) => forwardWhileReceiving(conns, c)
        | Admit(c) => joinWhileReceiving(conns, c)
        | ForwardFailed => stay(p, "ignoreFailedForwardWhileReceiving")
        | Detach(c) => leaveWhileReceiving(conns, c)
        | Release => releaseReceiving(conns)
        | ReceiverFps => broadcastFps(conns)
        | ReceiverError => broadcastError(conns)
        | ReceiverStopped => stopWhileReceiving(conns)
      }
      | Stopped(conns) => match e {
        | Attach(c) => forwardWhileStopped(conns, c)
        | Admit(c) => restartOnAttach(conns, c)
        | ForwardFailed => stay(p, "ignoreFailedForwardWhileStopped")
        | Detach(c) => leaveWhileStopped(conns, c)
        | Release => releaseStopped(conns)
        | ReceiverFps => broadcastFpsWhileStopped(conns)
        | ReceiverError => broadcastErrorWhileStopped(conns)
        | ReceiverStopped => repeatStopWhenStopped(conns)
      }
      | Released => match e {
        | Attach(c) => refuseWhenReleased(c)
        | Admit(c) => refuseAfterRelease(c)
        | ForwardFailed => stay(p, "ignoreFailedForwardWhenReleased")
        | Detach(_) => stay(p, "ignoreDetachWhenReleased")
        | Release => stay(p, "ignoreReleaseWhenReleased")
        | ReceiverFps => stay(p, "ignoreFpsWhenReleased")
        | ReceiverError => stay(p, "ignoreErrorWhenReleased")
        | ReceiverStopped => stay(p, "ignoreStopWhenReleased")
      }
    }

  // ---- connection transitions (sender-connection.ts CONNECTION_TRANSITIONS) ----

  pure def keep(p: ConnectionPhase, edge: str): ConnectionStep = { next: p, effects: List(), edge: edge }

  pure def attachForward: ConnectionStep = { next: Attached, effects: List(), edge: "attachForward" }
  pure def disposeLateForward: ConnectionStep = { next: Detached, effects: [DisposeForward], edge: "disposeLateForward" }
  pure def detachOnDispose: ConnectionStep = { next: Detached, effects: [DisposeForward, Leave], edge: "detachOnDispose" }
  pure def severAttached: ConnectionStep = { next: Detached, effects: [DisposeForward], edge: "severAttached" }
  pure def severPending: ConnectionStep = { next: Detached, effects: List(), edge: "severPending" }
  pure def notifyFps: ConnectionStep = { next: Attached, effects: [NotifyFps], edge: "notifyFps" }
  pure def notifyError: ConnectionStep = { next: Attached, effects: [NotifyError], edge: "notifyError" }

  pure def reduceConnection(p: ConnectionPhase, e: ConnectionEvent): ConnectionStep =
    match p {
      | Pending => match e {
        | Forwarded => attachForward
        | Sever => severPending
        | Dispose => keep(p, "unmatched")
        | ConnectionFps => keep(p, "unmatched")
        | ConnectionError => keep(p, "unmatched")
      }
      | Attached => match e {
        | Forwarded => keep(p, "unmatched")
        | Dispose => detachOnDispose
        | Sever => severAttached
        | ConnectionFps => notifyFps
        | ConnectionError => notifyError
      }
      | Detached => match e {
        | Forwarded => disposeLateForward
        | Dispose => if (DISPOSE_IGNORES_PHASE) { ...detachOnDispose, edge: "ignoreDisposeWhenDetached" } else keep(p, "ignoreDisposeWhenDetached")
        | Sever => keep(p, "ignoreSeverWhenDetached")
        | ConnectionFps => if (DELIVER_TO_DETACHED) { ...keep(p, "dropFpsWhenDetached"), effects: [NotifyFps] } else keep(p, "dropFpsWhenDetached")
        | ConnectionError => if (DELIVER_TO_DETACHED) { ...keep(p, "dropErrorWhenDetached"), effects: [NotifyError] } else keep(p, "dropErrorWhenDetached")
      }
    }

  // ---- the plugin (sender.ts) and the drivers ----

  // ---- plugin machine (sender-source-lifecycle.ts) ----

  type SourcePhase = Open | Disposed
  type SourceEvent = SourceConnect | SourceDispose
  type SourceEffect = UseRegistry | RefuseConnect | ReleaseEntries
  type SourceStep = { next: SourcePhase, effects: List[SourceEffect], edge: str }

  // open + connect: look the receiver up in (or add it to) the registry
  pure def acquireWhileOpen: SourceStep = { next: Open, effects: [UseRegistry], edge: "acquireWhileOpen" }
  // disposed + connect: throw FrameSourceDisposedError, touch nothing
  pure def refuseConnectWhenDisposed: SourceStep =
    if (REFUSE_CONNECT_AFTER_DISPOSE) { next: Disposed, effects: [RefuseConnect], edge: "refuseConnectWhenDisposed" }
    else { next: Disposed, effects: [UseRegistry], edge: "refuseConnectWhenDisposed" }
  // open + dispose: release every registered receiver
  pure def disposeOpen: SourceStep = { next: Disposed, effects: [ReleaseEntries], edge: "disposeOpen" }
  // disposed + dispose: nothing left to release
  pure def ignoreDisposeWhenDisposed: SourceStep =
    if (REFUSE_CONNECT_AFTER_DISPOSE) { next: Disposed, effects: List(), edge: "ignoreDisposeWhenDisposed" }
    else { next: Disposed, effects: [ReleaseEntries], edge: "ignoreDisposeWhenDisposed" }

  pure def hasEffect(effects: List[SourceEffect], wanted: SourceEffect): bool =
    effects.foldl(false, (acc, eff) => acc or eff == wanted)

  pure def reduceSource(p: SourcePhase, e: SourceEvent): SourceStep =
    match p {
      | Open => match e { | SourceConnect => acquireWhileOpen | SourceDispose => disposeOpen }
      | Disposed => match e { | SourceConnect => refuseConnectWhenDisposed | SourceDispose => ignoreDisposeWhenDisposed }
    }

  type Receiver = { choice: FlipYChoice, phase: ReceiverPhase }
  type Connection = { receiver: int, choice: FlipYChoice, phase: ConnectionPhase }

  type Work =
    | ToReceiver({ rid: int, event: ReceiverEvent })
    | ToConnection({ cid: int, event: ConnectionEvent })
    | RunReceiverEffect({ rid: int, effect: ReceiverEffect })
    | RunConnectionEffect({ cid: int, effect: ConnectionEffect })
    // only in the EFFECTS_BEFORE_ASSIGN bug: the deferred phase assignment
    | AssignReceiver({ rid: int, phase: ReceiverPhase })

  type State = {
    source: SourcePhase, // the plugin's phase
    registry: FlipYChoice -> int, // the open phase's receivers (NONE = no entry)
    receivers: int -> Receiver,
    connections: int -> Connection,
    nextReceiver: int,
    nextConnection: int,
    stack: List[Work],
    victim: int, // the connection the next onFps / onError callback disposes (NONE = none)
    reconnect: bool, // the next onError callback calls plugin.connect for `reconnectChoice` (re-entrant)
    reconnectChoice: FlipYChoice,
    forwardThrows: bool, // the next forwardFrames call throws
    orphans: Set[int], // connections whose connect() threw: no handle was ever returned
    // ---- ghost: effects as they ran ----
    starts: int -> int,
    running: int -> bool, // the real receiver is started (start() ran, no stop / dispose since)
    startedWhileRunning: bool, // start() ran on a receiver that was already running
    admittedSinceStop: int -> bool, // a connection was admitted after the receiver's last self-stop
    receiverDisposals: int -> int,
    forwardsLive: int -> bool,
    forwardDisposals: int -> int,
    notifiedUnattached: bool,
    unmatched: bool,
    reentered: bool, // an onError callback re-entered plugin.connect during a stop broadcast
    reentrantConnection: int, // the connection that re-entrant connect created (NONE until then)
    restartedReentrant: bool, // restartOnAttach admitted that connection: the re-entrant path restarted a stopped receiver
    factoryReentered: bool, // a receiver factory re-entered plugin.connect and the outer register found the key taken
    receiverWatermark: int, // receivers below it existed at the last plugin dispose
    connectionWatermark: int,
  }

  var s: State

  // toReceiverKey: flipY is part of the key; the platform default is its own key.
  pure def keyOf(choice: FlipYChoice): FlipYChoice =
    if (KEY_MERGES_DEFAULT and choice == PlatformDefault) Explicit(true) else choice

  pure def push(st: State, items: List[Work]): State = { ...st, stack: items.concat(st.stack) }

  // SharedReceiver.dispatch: reduce, assign, then run the effects in order.
  // In the EFFECTS_BEFORE_ASSIGN bug the stop's assignment runs after its effects.
  pure def dispatchReceiver(st: State, rid: int, e: ReceiverEvent): State = {
    val step = reduceReceiver(st.receivers.get(rid).phase, e)
    val admitsReentrant = match e { | Admit(c) => c == st.reentrantConnection | _ => false }
    val flagged = {
      ...st,
      unmatched: st.unmatched or step.edge == "unmatched",
      restartedReentrant: st.restartedReentrant or (step.edge == "restartOnAttach" and admitsReentrant),
    }
    val effects = step.effects.foldl(List(), (acc, eff) => acc.append(RunReceiverEffect({ rid: rid, effect: eff })))
    if (EFFECTS_BEFORE_ASSIGN and step.edge == "stopWhileReceiving") push(flagged, effects.append(AssignReceiver({ rid: rid, phase: step.next })))
    else push({ ...flagged, receivers: flagged.receivers.setBy(rid, r => { ...r, phase: step.next }) }, effects)
  }

  // SenderConnection.dispatch
  pure def dispatchConnection(st: State, cid: int, e: ConnectionEvent): State = {
    val step = reduceConnection(st.connections.get(cid).phase, e)
    val assigned = {
      ...st,
      connections: st.connections.setBy(cid, c => { ...c, phase: step.next }),
      unmatched: st.unmatched or step.edge == "unmatched",
    }
    push(assigned, step.effects.foldl(List(), (acc, eff) => acc.append(RunConnectionEffect({ cid: cid, effect: eff }))))
  }

  // SharedReceiver's runEffect
  pure def runReceiverEffect(st: State, rid: int, eff: ReceiverEffect): State =
    match eff {
      // receiver.forwardFrames(...). A throw unwinds the whole public call
      // (the stack is dropped) and connect() rethrows; otherwise the forward
      // comes back as `admit` (or, in the bug, straight to the connection).
      | Forward(c) =>
        // On a throw the driver dispatches forward-failed, then rethrows,
        // which unwinds every outer effect (the rest of the stack).
        if (st.forwardThrows) {
          ...st,
          stack: [ToReceiver({ rid: rid, event: ForwardFailed })],
          forwardThrows: false,
          orphans: st.orphans.union(Set(c)),
        }
        else {
          val made = { ...st, forwardsLive: st.forwardsLive.put(c, true) }
          if (ADMIT_BEFORE_FORWARD) push(made, [ToConnection({ cid: c, event: Forwarded })])
          else push(made, [ToReceiver({ rid: rid, event: Admit(c) })])
        }
      | HandForward(c) => push({ ...st, admittedSinceStop: st.admittedSinceStop.set(rid, true) }, [ToConnection({ cid: c, event: Forwarded })])
      // start() is a no-op on a disposed receiver
      | Start => {
        ...st,
        starts: st.starts.setBy(rid, n => n + 1),
        startedWhileRunning: st.startedWhileRunning or st.running.get(rid),
        running: st.running.set(rid, st.receiverDisposals.get(rid) == 0),
      }
      | SeverConnection(c) => push(st, [ToConnection({ cid: c, event: Sever })])
      | DisposeReceiver => {
        ...st,
        receiverDisposals: st.receiverDisposals.setBy(rid, n => n + 1),
        running: st.running.set(rid, false),
      }
      // forget: drop the registry entry only while it still points at this receiver
      | Forget => {
        val key = keyOf(st.receivers.get(rid).choice)
        if (st.registry.get(key) == rid) { ...st, registry: st.registry.set(key, NONE) } else st
      }
      | DeliverFps(c) => push(st, [ToConnection({ cid: c, event: ConnectionFps })])
      | DeliverError(c) => push(st, [ToConnection({ cid: c, event: ConnectionError })])
    }

  // A user callback ran: record whether its connection was attached, let it
  // dispose the chosen victim once, and (during a stop broadcast) let it call
  // plugin.connect for the same key once. Both run depth first, before the
  // rest of the broadcast.
  pure def notify(st: State, cid: int): State = {
    val seen = { ...st, notifiedUnattached: st.notifiedUnattached or st.connections.get(cid).phase != Attached }
    val disposed =
      if (seen.victim == NONE) seen
      else push({ ...seen, victim: NONE }, [ToConnection({ cid: seen.victim, event: Dispose })])
    if (not(disposed.reconnect) or disposed.nextConnection >= MAX_CONNECTIONS) { ...disposed, reconnect: false }
    else pluginConnect({ ...disposed, reconnect: false, reentered: true, reentrantConnection: disposed.nextConnection }, disposed.reconnectChoice)
  }

  // SenderConnection's runEffect
  pure def runConnectionEffect(st: State, cid: int, eff: ConnectionEffect): State =
    match eff {
      | DisposeForward => {
        ...st,
        forwardsLive: st.forwardsLive.set(cid, false),
        forwardDisposals: st.forwardDisposals.setBy(cid, n => n + 1),
      }
      | Leave => push(st, [ToReceiver({ rid: st.connections.get(cid).receiver, event: Detach(cid) })])
      | NotifyFps => notify(st, cid)
      | NotifyError => notify(st, cid)
    }

  pure def drainOne(st: State): State =
    if (st.stack.length() == 0) st
    else {
      val top = st.stack.head()
      val rest = { ...st, stack: st.stack.tail() }
      match top {
        | ToReceiver(w) => dispatchReceiver(rest, w.rid, w.event)
        | ToConnection(w) => dispatchConnection(rest, w.cid, w.event)
        | RunReceiverEffect(w) => runReceiverEffect(rest, w.rid, w.effect)
        | RunConnectionEffect(w) => runConnectionEffect(rest, w.cid, w.effect)
        | AssignReceiver(w) => { ...rest, receivers: rest.receivers.setBy(w.rid, r => { ...r, phase: w.phase }) }
      }
    }

  pure def drain(st: State): State = range(0, MAX_WORK).foldl(st, (acc, _) => drainOne(acc))

  // ---- environment actions: the public calls and the receiver's emitter ----

  action init = all {
    s' = {
      source: Open,
      registry: CHOICES.mapBy(_ => NONE),
      receivers: Map(),
      connections: Map(),
      nextReceiver: 0,
      nextConnection: 0,
      stack: List(),
      victim: NONE,
      reconnect: false,
      reconnectChoice: PlatformDefault,
      forwardThrows: false,
      orphans: Set(),
      starts: Map(),
      running: Map(),
      startedWhileRunning: false,
      admittedSinceStop: Map(),
      receiverDisposals: Map(),
      forwardsLive: Map(),
      forwardDisposals: Map(),
      notifiedUnattached: false,
      unmatched: false,
      reentered: false,
      reentrantConnection: NONE,
      restartedReentrant: false,
      factoryReentered: false,
      receiverWatermark: 0,
      connectionWatermark: 0,
    },
  }

  // createReceiver: a new idle receiver, not registered yet.
  pure def buildReceiver(st: State, choice: FlipYChoice): { st: State, rid: int } = {
    val rid = st.nextReceiver
    {
      st: {
        ...st,
        receivers: st.receivers.put(rid, { choice: choice, phase: Idle }),
        nextReceiver: rid + 1,
        starts: st.starts.put(rid, 0),
        running: st.running.put(rid, false),
        admittedSinceStop: st.admittedSinceStop.put(rid, false),
        receiverDisposals: st.receiverDisposals.put(rid, 0),
      },
      rid: rid,
    }
  }

  // The `register` event for a receiver the driver built. registerWhileOpen
  // adds it when the key is free. Its taken-key branch (the key was taken by
  // a connect the receiver factory re-entered, #292) releases the newcomer
  // and uses the registered receiver; `pre` is that release, run before the
  // outer attach.
  pure def register(st: State, rid: int, choice: FlipYChoice): { st: State, rid: int, pre: List[Work] } = {
    val key = keyOf(choice)
    val taken = st.registry.get(key)
    if (taken == NONE) { st: { ...st, registry: st.registry.set(key, rid) }, rid: rid, pre: List() }
    else if (REGISTER_REUSES_EXISTING)
      { st: { ...st, factoryReentered: true }, rid: taken, pre: [ToReceiver({ rid: rid, event: Release })] }
    // before #292: the outer register overwrites the inner receiver's entry
    else { st: { ...st, factoryReentered: true, registry: st.registry.set(key, rid) }, rid: rid, pre: List() }
  }

  // SenderFrameSource.acquire: the registered receiver, or a new one.
  pure def acquire(st: State, choice: FlipYChoice): { st: State, rid: int, pre: List[Work] } = {
    val existing = st.registry.get(keyOf(choice))
    if (existing != NONE) { st: st, rid: existing, pre: List() }
    else {
      val built = buildReceiver(st, choice)
      register(built.st, built.rid, choice)
    }
  }

  // The rest of plugin.connect: create the connection and dispatch `attach`
  // (after `pre`). The work is pushed on top of the stack (depth first).
  pure def attachConnection(st: State, rid: int, choice: FlipYChoice, pre: List[Work]): State = {
    val cid = st.nextConnection
    val created = {
      ...st,
      connections: st.connections.put(cid, { receiver: rid, choice: choice, phase: Pending }),
      nextConnection: cid + 1,
      forwardsLive: st.forwardsLive.put(cid, false),
      forwardDisposals: st.forwardDisposals.put(cid, 0),
    }
    push(created, pre.append(ToReceiver({ rid: rid, event: Attach(cid) })))
  }

  // plugin.connect(id, target, { flipY }) up to the attach it dispatches.
  pure def beginConnect(st: State, choice: FlipYChoice): State = {
    val acquired = acquire(st, choice)
    attachConnection(acquired.st, acquired.rid, choice, acquired.pre)
  }

  // plugin.connect: the plugin machine first; a refused connect (a disposed
  // plugin) throws before acquiring anything.
  pure def pluginConnect(st: State, choice: FlipYChoice): State = {
    val step = reduceSource(st.source, SourceConnect)
    val assigned = { ...st, source: step.next }
    if (hasEffect(step.effects, RefuseConnect)) assigned
    else beginConnect(assigned, choice)
  }

  // plugin.connect whose receiver factory calls plugin.connect for the same
  // key before it returns (#292). The inner connect runs to completion (the
  // stack is empty between public calls), then the outer `register` meets
  // the entry it added. Only reached from the top-level `connect`: Quint has
  // no recursion, and the onError re-entry already covers a connect nested in
  // a broadcast.
  pure def pluginConnectReentrantFactory(st: State, choice: FlipYChoice): State = {
    val step = reduceSource(st.source, SourceConnect)
    val assigned = { ...st, source: step.next }
    if (hasEffect(step.effects, RefuseConnect)) assigned
    else if (assigned.registry.get(keyOf(choice)) != NONE) beginConnect(assigned, choice)
    else {
      val built = buildReceiver(assigned, choice)
      val inner = drain(pluginConnect(built.st, choice))
      val registered = register(inner, built.rid, choice)
      attachConnection(registered.st, registered.rid, choice, registered.pre)
    }
  }

  // plugin.connect(id, target, { flipY })
  action connect = {
    nondet choice = CHOICES.oneOf()
    nondet forwardThrows = Set(true, false).oneOf()
    // the receiver factory re-enters plugin.connect for the same key (#292);
    // kept apart from a throwing forwardFrames, which the inner connect would hit
    nondet factoryReenters = Set(true, false).oneOf()
    val start = { ...s, forwardThrows: forwardThrows }
    all {
      s.nextConnection < (if (factoryReenters) MAX_CONNECTIONS - 1 else MAX_CONNECTIONS),
      not(factoryReenters and forwardThrows),
      s' = {
        ...drain(if (factoryReenters) pluginConnectReentrantFactory(start, choice) else pluginConnect(start, choice)),
        forwardThrows: false,
      },
    }
  }

  // forward.dispose() on a handle connect() returned (possibly stale)
  action disposeConnection = all {
    s.connections.keys().exclude(s.orphans).size() > 0,
    nondet cid = s.connections.keys().exclude(s.orphans).oneOf()
    s' = drain(push(s, [ToConnection({ cid: cid, event: Dispose })])),
  }

  // plugin.dispose(): the plugin machine assigns Disposed (the registry goes
  // with the open phase), then its release effect releases every entry.
  action disposePlugin = {
    val step = reduceSource(s.source, SourceDispose)
    val releases = hasEffect(step.effects, ReleaseEntries)
    val entries = if (releases) CHOICES.map(k => s.registry.get(k)).filter(rid => rid != NONE) else Set()
    val assigned = { ...s, source: step.next }
    val cleared =
      if (not(releases)) assigned
      else {
        ...assigned,
        registry: CHOICES.mapBy(_ => NONE),
        receiverWatermark: s.nextReceiver,
        connectionWatermark: s.nextConnection,
      }
    s' = drain(push(cleared, toList(entries).foldl(List(), (acc, rid) => acc.append(ToReceiver({ rid: rid, event: Release })))))
  }

  // the receiver emits "fps" / "error"; the first callback may dispose `victim`
  action emit = all {
    s.receivers.keys().size() > 0,
    nondet rid = s.receivers.keys().oneOf()
    nondet victim = s.connections.keys().exclude(s.orphans).union(Set(NONE)).oneOf()
    nondet event = Set(ReceiverFps, ReceiverError).oneOf()
    s' = { ...drain(push({ ...s, victim: victim }, [ToReceiver({ rid: rid, event: event })])), victim: NONE },
  }

  // The circuit breaker: the running receiver stops itself, then emits a
  // ReceiverStoppedError. The first onError callback may dispose `victim`,
  // and may re-enter plugin.connect for the same key (`reconnect`) while the
  // breaker's emit is still on the stack.
  action receiverStopsItself = all {
    s.receivers.keys().exists(rid => s.running.get(rid)),
    nondet rid = s.receivers.keys().filter(r => s.running.get(r)).oneOf()
    nondet victim = s.connections.keys().exclude(s.orphans).union(Set(NONE)).oneOf()
    nondet reconnect = Set(true, false).oneOf()
    val halted = {
      ...s,
      victim: victim,
      reconnect: reconnect,
      reconnectChoice: s.receivers.get(rid).choice,
      running: s.running.set(rid, false),
      admittedSinceStop: s.admittedSinceStop.set(rid, false),
    }
    s' = { ...drain(push(halted, [ToReceiver({ rid: rid, event: ReceiverStopped })])), victim: NONE, reconnect: false },
  }

  action step = any { connect, disposeConnection, disposePlugin, emit, receiverStopsItself }

  // ---- invariants (checked between public calls; every action drains) ----

  pure def live(r: Receiver): bool = r.phase != Released

  // No idle receiver outlives a public call. Every live receiver is the
  // registry's entry for its key, and has at least one connection, all
  // attached. Released ones were disposed exactly once, live ones never.
  val noReceiverLeak = s.receivers.keys().forall(rid => {
    val r = s.receivers.get(rid)
    val registered = s.registry.get(keyOf(r.choice)) == rid
    val disposals = s.receiverDisposals.get(rid)
    match r.phase {
      // every connect either admits its connection or releases the receiver
      | Idle => false
      | Receiving(conns) =>
        registered and disposals == 0 and conns.size() > 0
          and conns.forall(c => s.connections.get(c).phase == Attached)
      | Stopped(conns) =>
        registered and disposals == 0 and conns.size() > 0
          and conns.forall(c => s.connections.get(c).phase == Attached)
      | Released => disposals == 1
    }
  })

  // At most one live receiver per flipY choice, and a connection only ever
  // shares a receiver built for the same choice.
  val oneReceiverPerKey = and {
    s.receivers.keys().forall(a => s.receivers.keys().forall(b =>
      a == b or not(live(s.receivers.get(a)) and live(s.receivers.get(b)) and s.receivers.get(a).choice == s.receivers.get(b).choice))),
    s.connections.keys().forall(c => s.connections.get(c).choice == s.receivers.get(s.connections.get(c).receiver).choice),
  }

  // start() never runs on a receiver that is already running (no double
  // start while receiving), and an idle receiver was never started.
  val noStartWhileRunning = and {
    not(s.startedWhileRunning),
    s.receivers.keys().forall(rid => s.receivers.get(rid).phase != Idle or s.starts.get(rid) == 0),
  }

  // A connection admitted after the receiver stopped itself gets a running
  // receiver: reconnecting after a stop makes frames flow again.
  val reattachRestarts = s.receivers.keys().forall(rid =>
    s.receivers.get(rid).phase == Released or not(s.admittedSinceStop.get(rid)) or s.running.get(rid))

  // onFps / onError run only for a connection that is attached right then.
  val eventsReachOnlyAttached = not(s.notifiedUnattached)

  // A dispose on an old handle changes nothing: no forward or receiver is
  // disposed twice, and the registry never points at a released receiver.
  val staleDisposeHarmless = and {
    s.connections.keys().forall(c => s.forwardDisposals.get(c) <= 1),
    s.receivers.keys().forall(rid => s.receiverDisposals.get(rid) <= 1),
    CHOICES.forall(k => s.registry.get(k) == NONE or live(s.receivers.get(s.registry.get(k)))),
  }

  // Everything that existed at the last plugin.dispose() is released and
  // detached, with its forward disposed. Later connects are not affected.
  val nothingLiveAfterPluginDispose = and {
    s.receivers.keys().forall(rid => rid >= s.receiverWatermark or s.receivers.get(rid).phase == Released),
    s.connections.keys().exclude(s.orphans).forall(c => c >= s.connectionWatermark or (s.connections.get(c).phase == Detached and not(s.forwardsLive.get(c)))),
    // a connect that threw left nothing behind
    s.orphans.forall(c => s.connections.get(c).phase == Pending and not(s.forwardsLive.get(c))),
  }

  // A disposed plugin builds nothing: no receiver or connection exists that
  // was created after the plugin's (first) dispose.
  val noReceiverAfterPluginDispose =
    s.source == Open or and {
      s.receivers.keys().forall(rid => rid < s.receiverWatermark),
      s.connections.keys().forall(c => c < s.connectionWatermark),
    }

  // No live receiver is unreachable from the registry: plugin.dispose()
  // releases exactly the registered receivers, so an unregistered live one
  // would leak (#292).
  val noOrphanReceiver = s.receivers.keys().forall(rid => {
    val r = s.receivers.get(rid)
    not(live(r)) or s.registry.get(keyOf(r.choice)) == rid
  })

  // Every (phase, event) pair that happens has a TS row.
  val noUnmatchedPair = not(s.unmatched)

  // MAX_WORK is enough to finish every public call.
  val drained = s.stack.length() == 0

  // Reachability witness, expected to be VIOLATED on `correct` (not a bug):
  // the search reaches a re-entrant reconnect from the stop broadcast's
  // onError AND restartOnAttach admits that very connection, restarting the
  // stopped receiver. A violation proves the path reattachRestarts guards is
  // explored; "[ok]" here would mean the search never got there.
  val neverRestartedByReentry = not(s.restartedReentrant)

  // Reachability witness, expected to be VIOLATED on `correct` (not a bug):
  // a receiver factory re-entered plugin.connect and the outer register met
  // the entry the inner connect added (#292).
  val neverFactoryReentered = not(s.factoryReentered)
}

module correct {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugStartOnEveryAttach {
  import frame_source_sender(START_ON_EVERY_ATTACH = true, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugKeyMergesDefault {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = true, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugKeepsEmptyReceiver {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = false, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugNoSeverOnRelease {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = false, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugDeliversToDetached {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = true, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugDisposeIgnoresPhase {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = true, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugAdmitBeforeForward {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = true, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugNoRestartAfterStop {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = false, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugKeepIdleAfterFailedForward {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = false, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugEffectsBeforeAssign {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = true, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = true).*
}

module bugConnectAfterDispose {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = false, REGISTER_REUSES_EXISTING = true).*
}

module bugRegisterOverwrites {
  import frame_source_sender(START_ON_EVERY_ATTACH = false, KEY_MERGES_DEFAULT = false, RELEASE_ON_LAST_DETACH = true, SEVER_ON_RELEASE = true, DELIVER_TO_DETACHED = false, DISPOSE_IGNORES_PHASE = false, ADMIT_BEFORE_FORWARD = false, RESTART_AFTER_STOP = true, RELEASE_IDLE_ON_FAILED_FORWARD = true, EFFECTS_BEFORE_ASSIGN = false, REFUSE_CONNECT_AFTER_DISPOSE = true, REGISTER_REUSES_EXISTING = false).*
}
