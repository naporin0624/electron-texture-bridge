// Model of packages/renderer/src/frame-source/router.ts and router-lifecycle.ts:
// createFrameSourceRouter's prefix checks, connect()'s longest-prefix
// routing (sortBySpecificity + the first-match createRunner), and the
// router lifecycle reducer:
//
//   RouterPhase = Open(plugins) | Disposed
//   RouterEvent = Dispose | Connect
//   RouterEffect = DisposePlugin(id) | RefuseConnect
//   edges: disposeOpen, ignoreDisposeWhenDisposed, allowConnectWhileOpen,
//          refuseConnectWhenDisposed (one `pure def` each)
//
// connect() dispatches Connect first; RefuseConnect makes the driver throw
// FrameSourceRouterDisposedError before any routing.
//
// Quint has no string operations, so a prefix / ref is a list of tokens:
// "a:b:" is ["a", "b"] and "a:b:x" is ["a", "b", "x"]; the empty prefix is
// []. A plugin's `id` is its registration index.
//
// plugin.dispose() may throw (nondeterministic per call); the driver keeps
// going and rethrows the first error, in reverse registration order.
//
//   invariant                      | correct | bug module
//   -------------------------------+---------+-------------------------
//   longestPrefixWins              | holds   | bugRegistrationOrder
//   unmatchedRejected              | holds   | bugUnmatchedToFirst
//   duplicateOrEmptyPrefixRejected | holds   | bugNoPrefixCheck
//   disposeAttemptsEveryPlugin     | holds   | bugStopOnThrow
//   noConnectAfterDispose          | holds   | bugConnectAfterDispose
//
// Holds (expect "[ok] No violation found"):
//   for inv in longestPrefixWins unmatchedRejected duplicateOrEmptyPrefixRejected disposeAttemptsEveryPlugin \
//     noConnectAfterDispose; do
//     pnpm exec quint run specs/frame_source_router.qnt --main=correct \
//       --invariant=$inv --max-steps=12 --max-samples=30000 --seed=1; done
//
// Violated (expect "[violation] Found an issue"):
//   pnpm exec quint run specs/frame_source_router.qnt --main=bugRegistrationOrder --invariant=longestPrefixWins --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_router.qnt --main=bugUnmatchedToFirst --invariant=unmatchedRejected --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_router.qnt --main=bugNoPrefixCheck --invariant=duplicateOrEmptyPrefixRejected --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_router.qnt --main=bugStopOnThrow --invariant=disposeAttemptsEveryPlugin --max-steps=12 --max-samples=30000 --seed=1
//   pnpm exec quint run specs/frame_source_router.qnt --main=bugConnectAfterDispose --invariant=noConnectAfterDispose --max-steps=12 --max-samples=30000 --seed=1
module frame_source_router {
  // The runner is built from the plugins in registration order instead of sortBySpecificity. Correct: false.
  const REGISTRATION_ORDER: bool
  // An unmatched ref goes to the first plugin instead of throwing UnknownFrameSourceError. Correct: false.
  const UNMATCHED_TO_FIRST: bool
  // createFrameSourceRouter runs assertPrefixes. Correct: true.
  const CHECK_PREFIXES: bool
  // The dispose driver stops at the first plugin that throws. Correct: false.
  const STOP_ON_THROW: bool
  // A disposed router still routes connect() instead of throwing
  // FrameSourceRouterDisposedError. Correct: false.
  const CONNECT_AFTER_DISPOSE: bool

  pure val NONE = -1

  type Prefix = List[str]
  type Plugin = { id: int, prefix: Prefix }

  pure val A: Prefix = ["a"]
  pure val AB: Prefix = ["a", "b"]
  pure val B: Prefix = ["b"]
  pure val EMPTY: Prefix = []

  // The plugin lists createFrameSourceRouter may be given.
  pure val CANDIDATES: Set[List[Prefix]] = Set(
    [A, AB], [AB, A], [A, AB, B], [B, AB, A], [A, A], [EMPTY, A], [A, EMPTY, B], [AB, B, AB], [EMPTY], [B],
  )
  pure val REFS: Set[Prefix] = Set(["a", "x"], ["a", "b", "x"], ["b", "x"], ["c", "x"], ["a"], ["b", "a", "x"])

  type RouterPhase = Open(List[Plugin]) | Disposed
  type RouterEvent = Dispose | Connect
  type RouterEffect = DisposePlugin(int) | RefuseConnect
  type RouterStep = { next: RouterPhase, effects: List[RouterEffect] }

  // the last connect() since the last dispose(); RefusedDisposed = threw FrameSourceRouterDisposedError
  type ConnectResult = NoConnect | Routed({ plugin: int, ref: Prefix, id: Prefix }) | Rejected(Prefix) | RefusedDisposed

  type State = {
    built: bool, // createFrameSourceRouter returned (false: it threw, or not called yet)
    given: List[Plugin], // what createFrameSourceRouter was called with
    phase: RouterPhase,
    lastConnect: ConnectResult,
    // ---- ghost ----
    attempts: int -> int, // plugin.dispose() calls per plugin
    throwing: Set[int], // plugins whose dispose() threw during the last router.dispose()
    rethrown: int, // the plugin whose error the last router.dispose() rethrew (NONE = returned)
  }

  var s: State

  // ---- helpers ----

  pure def startsWith(ref: Prefix, prefix: Prefix): bool =
    prefix.length() <= ref.length() and prefix.indices().forall(i => prefix[i] == ref[i])

  pure def reverse(l: List[Plugin]): List[Plugin] = l.foldl(List(), (acc, x) => [x].concat(acc))

  // sortBySpecificity: stable, longest prefix first (Array.prototype.sort is stable).
  pure def insertBySpecificity(sorted: List[Plugin], p: Plugin): List[Plugin] =
    sorted.select(q => q.prefix.length() >= p.prefix.length()).append(p)
      .concat(sorted.select(q => q.prefix.length() < p.prefix.length()))

  pure def sortBySpecificity(l: List[Plugin]): List[Plugin] = l.foldl(List(), insertBySpecificity)

  // createRunner over toProcessor: the first plugin whose prefix the ref starts with.
  pure def firstMatch(l: List[Plugin], ref: Prefix): int =
    l.foldl(NONE, (found, p) => if (found == NONE and startsWith(ref, p.prefix)) p.id else found)

  pure def prefixOf(l: List[Plugin], id: int): Prefix = l.select(p => p.id == id)[0].prefix

  pure def hasBadPrefix(l: List[Plugin]): bool =
    l.indices().exists(i => l[i].prefix == EMPTY or l.indices().exists(j => j < i and l[j].prefix == l[i].prefix))

  // ---- router lifecycle transitions (router-lifecycle.ts ROUTER_TRANSITIONS) ----

  pure def disposeOpen(plugins: List[Plugin]): RouterStep =
    { next: Disposed, effects: reverse(plugins).foldl(List(), (acc, p) => acc.append(DisposePlugin(p.id))) }

  pure def ignoreDisposeWhenDisposed: RouterStep = { next: Disposed, effects: List() }

  pure def allowConnectWhileOpen(plugins: List[Plugin]): RouterStep = { next: Open(plugins), effects: List() }

  pure def refuseConnectWhenDisposed: RouterStep =
    { next: Disposed, effects: if (CONNECT_AFTER_DISPOSE) List() else [RefuseConnect] }

  pure def reduceRouter(p: RouterPhase, e: RouterEvent): RouterStep =
    match p {
      | Open(plugins) => match e {
        | Dispose => disposeOpen(plugins)
        | Connect => allowConnectWhileOpen(plugins)
      }
      | Disposed => match e {
        | Dispose => ignoreDisposeWhenDisposed
        | Connect => refuseConnectWhenDisposed
      }
    }

  // The driver: run each DisposePlugin, collect results, rethrow the first error.
  type Drive = { st: State, stopped: bool }

  pure def runEffect(drive: Drive, effect: RouterEffect, throws: Set[int]): Drive =
    if (drive.stopped) drive
    else match effect {
      | DisposePlugin(id) => {
        val st = drive.st
        val threw = throws.contains(id)
        {
          st: {
            ...st,
            attempts: st.attempts.setBy(id, n => n + 1),
            throwing: if (threw) st.throwing.union(Set(id)) else st.throwing,
            rethrown: if (threw and st.rethrown == NONE) id else st.rethrown,
          },
          stopped: STOP_ON_THROW and threw,
        }
      }
      | RefuseConnect => drive // only a Connect step has it
    }

  // ---- actions ----

  action init = {
    nondet prefixes = CANDIDATES.oneOf()
    val given = range(0, prefixes.length()).foldl(List(), (acc, i) => acc.append({ id: i, prefix: prefixes[i] }))
    s' = {
      built: not(CHECK_PREFIXES and hasBadPrefix(given)),
      given: given,
      phase: Open(given),
      lastConnect: NoConnect,
      attempts: prefixes.indices().mapBy(_ => 0),
      throwing: Set(),
      rethrown: NONE,
    }
  }

  // router.connect(ref, target): dispatch Connect (a RefuseConnect effect
  // throws), then route.
  action connect = all {
    s.built,
    nondet ref = REFS.oneOf()
    val step = reduceRouter(s.phase, Connect)
    val order = if (REGISTRATION_ORDER) s.given else sortBySpecificity(s.given)
    val matched = firstMatch(order, ref)
    val routedTo = if (matched == NONE and UNMATCHED_TO_FIRST) s.given[0].id else matched
    s' = {
      ...s,
      phase: step.next,
      lastConnect: if (step.effects.indices().exists(i => step.effects[i] == RefuseConnect)) RefusedDisposed
        else if (routedTo == NONE) Rejected(ref)
        else Routed({ plugin: routedTo, ref: ref, id: ref.slice(prefixOf(s.given, routedTo).length(), ref.length()) }),
    },
  }

  // router.dispose(); `throws` = the plugins whose dispose() throws this time
  action dispose = all {
    s.built,
    nondet throws = s.given.indices().powerset().oneOf()
    val step = reduceRouter(s.phase, Dispose)
    val start = { st: { ...s, phase: step.next, rethrown: NONE, throwing: Set(), lastConnect: NoConnect }, stopped: false }
    s' = step.effects.foldl(start, (drive, effect) => runEffect(drive, effect, throws)).st,
  }

  action step = any { connect, dispose }

  // ---- invariants ----

  // No plugin whose prefix the routed ref starts with has a longer prefix than the one it went to.
  val longestPrefixWins = match s.lastConnect {
    | Routed(r) => {
      val routedLength = prefixOf(s.given, r.plugin).length()
      s.given.indices().forall(i => not(startsWith(r.ref, s.given[i].prefix) and s.given[i].prefix.length() > routedLength))
    }
    | _ => true
  }

  // A ref is rejected exactly when no plugin's prefix matches it; a routed
  // ref went to a plugin whose prefix it starts with, minus that prefix.
  val unmatchedRejected = match s.lastConnect {
    | Rejected(ref) => s.given.indices().forall(i => not(startsWith(ref, s.given[i].prefix)))
    | Routed(r) => startsWith(r.ref, prefixOf(s.given, r.plugin)) and prefixOf(s.given, r.plugin).concat(r.id) == r.ref
    | NoConnect => true
    | RefusedDisposed => true
  }

  // A router only exists for unique, non-empty prefixes, and such lists are never refused.
  val duplicateOrEmptyPrefixRejected = s.built == not(hasBadPrefix(s.given))

  // Once disposed, every plugin's dispose() ran exactly once, and the rethrown
  // error is the first one in reverse registration order.
  val disposeAttemptsEveryPlugin = match s.phase {
    | Disposed => and {
      s.given.indices().forall(i => s.attempts.get(i) == 1),
      s.rethrown == reverse(s.given).foldl(NONE, (found, p) => if (found == NONE and s.throwing.contains(p.id)) p.id else found),
    }
    | Open(_) => s.given.indices().forall(i => s.attempts.get(i) == 0)
  }

  // A disposed router routes nothing: connect() throws
  // FrameSourceRouterDisposedError, and an open router never does.
  val noConnectAfterDispose = match s.phase {
    | Disposed => s.lastConnect == NoConnect or s.lastConnect == RefusedDisposed
    | Open(_) => s.lastConnect != RefusedDisposed
  }
}

module correct {
  import frame_source_router(REGISTRATION_ORDER = false, UNMATCHED_TO_FIRST = false, CHECK_PREFIXES = true, STOP_ON_THROW = false, CONNECT_AFTER_DISPOSE = false).*
}

module bugRegistrationOrder {
  import frame_source_router(REGISTRATION_ORDER = true, UNMATCHED_TO_FIRST = false, CHECK_PREFIXES = true, STOP_ON_THROW = false, CONNECT_AFTER_DISPOSE = false).*
}

module bugUnmatchedToFirst {
  import frame_source_router(REGISTRATION_ORDER = false, UNMATCHED_TO_FIRST = true, CHECK_PREFIXES = true, STOP_ON_THROW = false, CONNECT_AFTER_DISPOSE = false).*
}

module bugNoPrefixCheck {
  import frame_source_router(REGISTRATION_ORDER = false, UNMATCHED_TO_FIRST = false, CHECK_PREFIXES = false, STOP_ON_THROW = false, CONNECT_AFTER_DISPOSE = false).*
}

module bugStopOnThrow {
  import frame_source_router(REGISTRATION_ORDER = false, UNMATCHED_TO_FIRST = false, CHECK_PREFIXES = true, STOP_ON_THROW = true, CONNECT_AFTER_DISPOSE = false).*
}

module bugConnectAfterDispose {
  import frame_source_router(REGISTRATION_ORDER = false, UNMATCHED_TO_FIRST = false, CHECK_PREFIXES = true, STOP_ON_THROW = false, CONNECT_AFTER_DISPOSE = true).*
}
