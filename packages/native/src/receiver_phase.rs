//! `TextureReceiver`'s push lifecycle as a pure reducer, and the pending-handle
//! cell it shares with the native push thread. Modeled by
//! `specs/texture_receiver_push.qnt`: the phases have the same names; the
//! spec splits each effect that touches native state into the ordered steps
//! the driver runs (`Retire` = `ClearCallback` → `AbortTsfn` → `CloseCell`,
//! `Shutdown` = `Retire` → `DestroyNative`, `Discard` = `AbortTsfn` →
//! `CloseCell`), so the push thread can interleave between them.
//!
//! Generic over the native receiver `R`, the push subscription `S` and the
//! JS callback `F`, so the transitions are tested without FFI.

use std::sync::{Arc, Mutex, MutexGuard};

/// The receiver's lifecycle. The subscription exists only while `Pushing`, and
/// only next to a live receiver.
pub enum ReceiverPhase<R, S> {
    Polling { receiver: R },
    Pushing { receiver: R, subscription: S },
    Stopped,
}

pub enum ReceiverEvent<F, S> {
    /// `onSharedTexture(callback)`.
    Subscribe(F),
    /// `onSharedTexture(null)`.
    Unsubscribe,
    /// Follow-up of `Create`: the subscription the driver built.
    Subscribed(S),
    /// `stop()` and `Drop`.
    Stop,
}

/// Effects, run by the driver in order after the next phase is stored.
pub enum ReceiverEffect<R, S, F> {
    /// Build a subscription for `F`; the driver dispatches `Subscribed`.
    Create(F),
    /// Point the native callback at the next phase's subscription.
    Install,
    /// Clear the native callback (on the next phase's receiver), then abort the
    /// TSFN and close the subscription's pending cell.
    Retire(S),
    /// A subscription that never had a callback installed: abort and close.
    Discard(S),
    /// Retire `subscription` (if any) on `receiver`, then destroy `receiver`.
    Shutdown {
        receiver: R,
        subscription: Option<S>,
    },
    /// The call reached a stopped receiver.
    RejectStopped,
}

pub type ReceiverStep<R, S, F> = (ReceiverPhase<R, S>, Vec<ReceiverEffect<R, S, F>>);

pub fn reduce<R, S, F>(
    phase: ReceiverPhase<R, S>,
    event: ReceiverEvent<F, S>,
) -> ReceiverStep<R, S, F> {
    match (phase, event) {
        (ReceiverPhase::Polling { receiver }, ReceiverEvent::Subscribe(callback)) => (
            ReceiverPhase::Polling { receiver },
            vec![ReceiverEffect::Create(callback)],
        ),
        (ReceiverPhase::Polling { receiver }, ReceiverEvent::Unsubscribe) => {
            (ReceiverPhase::Polling { receiver }, vec![])
        }
        (ReceiverPhase::Polling { receiver }, ReceiverEvent::Subscribed(subscription)) => (
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            },
            vec![ReceiverEffect::Install],
        ),
        (ReceiverPhase::Polling { receiver }, ReceiverEvent::Stop) => (
            ReceiverPhase::Stopped,
            vec![ReceiverEffect::Shutdown {
                receiver,
                subscription: None,
            }],
        ),
        (
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            },
            ReceiverEvent::Subscribe(callback),
        ) => (
            ReceiverPhase::Polling { receiver },
            vec![
                ReceiverEffect::Retire(subscription),
                ReceiverEffect::Create(callback),
            ],
        ),
        (
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            },
            ReceiverEvent::Unsubscribe,
        ) => (
            ReceiverPhase::Polling { receiver },
            vec![ReceiverEffect::Retire(subscription)],
        ),
        (
            ReceiverPhase::Pushing {
                receiver,
                subscription: old,
            },
            ReceiverEvent::Subscribed(subscription),
        ) => (
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            },
            vec![ReceiverEffect::Retire(old), ReceiverEffect::Install],
        ),
        (
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            },
            ReceiverEvent::Stop,
        ) => (
            ReceiverPhase::Stopped,
            vec![ReceiverEffect::Shutdown {
                receiver,
                subscription: Some(subscription),
            }],
        ),
        (ReceiverPhase::Stopped, ReceiverEvent::Subscribe(_) | ReceiverEvent::Unsubscribe) => {
            (ReceiverPhase::Stopped, vec![ReceiverEffect::RejectStopped])
        }
        (ReceiverPhase::Stopped, ReceiverEvent::Subscribed(subscription)) => (
            ReceiverPhase::Stopped,
            vec![ReceiverEffect::Discard(subscription)],
        ),
        (ReceiverPhase::Stopped, ReceiverEvent::Stop) => (ReceiverPhase::Stopped, vec![]),
    }
}

impl<R, S> ReceiverPhase<R, S> {
    /// The receiver, while one is alive. Locates; decides nothing.
    pub fn receiver(&self) -> Option<&R> {
        match self {
            ReceiverPhase::Polling { receiver } | ReceiverPhase::Pushing { receiver, .. } => {
                Some(receiver)
            }
            ReceiverPhase::Stopped => None,
        }
    }

    pub fn receiver_mut(&mut self) -> Option<&mut R> {
        match self {
            ReceiverPhase::Polling { receiver } | ReceiverPhase::Pushing { receiver, .. } => {
                Some(receiver)
            }
            ReceiverPhase::Stopped => None,
        }
    }

    /// The receiver and its subscription, while pushing.
    pub fn pushing_mut(&mut self) -> Option<(&mut R, &S)> {
        match self {
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            } => Some((receiver, subscription)),
            ReceiverPhase::Polling { .. } | ReceiverPhase::Stopped => None,
        }
    }
}

/// The native receiver as the teardown sees it.
pub trait PushSource {
    /// Stop invoking the frame callback. Returns only once no callback is
    /// running or can start (the barrier `retire` relies on).
    fn clear_callback(&mut self);
    /// Release the native receiver.
    fn destroy(&mut self);
}

/// A push subscription as the teardown sees it.
pub trait Retirable {
    /// Abort the TSFN, then close the pending cell and release what it held.
    fn shut_down(&mut self);
}

/// `Retire`: stop native push delivery, then tear the subscription down, so
/// the TSFN is aborted and queued handles are released after the last push.
pub fn retire<R: PushSource, S: Retirable>(receiver: &mut R, mut subscription: S) {
    receiver.clear_callback();
    subscription.shut_down();
}

/// `Shutdown`: retire the subscription (if any), then destroy the receiver.
pub fn shut_down_receiver<R: PushSource, S: Retirable>(mut receiver: R, subscription: Option<S>) {
    if let Some(subscription) = subscription {
        retire(&mut receiver, subscription);
    }
    receiver.destroy();
}

/// Native handles queued on a subscription's TSFN but not yet handed to JS.
/// Shared with the native push thread; `Closed` once the subscription is
/// retired, after which a late push closes its own handle.
pub enum PendingCell {
    Open(Vec<u64>),
    Closed,
}

pub type SharedPending = Arc<Mutex<PendingCell>>;

pub fn open_pending() -> SharedPending {
    Arc::new(Mutex::new(PendingCell::Open(Vec::new())))
}

fn lock(cell: &SharedPending) -> MutexGuard<'_, PendingCell> {
    cell.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Queue `handle`. `false` means the cell is closed and the caller still owns
/// the handle (and must close it).
pub fn admit_pending(cell: &SharedPending, handle: u64) -> bool {
    match &mut *lock(cell) {
        PendingCell::Open(handles) => {
            handles.push(handle);
            true
        }
        PendingCell::Closed => false,
    }
}

/// Remove one occurrence of `handle`. Returns whether it was queued (i.e.
/// whether the caller now owns it).
pub fn take_pending(cell: &SharedPending, handle: u64) -> bool {
    match &mut *lock(cell) {
        PendingCell::Open(handles) => match handles.iter().position(|&queued| queued == handle) {
            Some(index) => {
                handles.swap_remove(index);
                true
            }
            None => false,
        },
        PendingCell::Closed => false,
    }
}

/// Switch the cell to `Closed` and return the handles that were still queued;
/// the caller closes them. Closing a closed cell returns nothing.
pub fn close_pending(cell: &SharedPending) -> Vec<u64> {
    match std::mem::replace(&mut *lock(cell), PendingCell::Closed) {
        PendingCell::Open(handles) => handles,
        PendingCell::Closed => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test doubles: the receiver and subscription are labels, the callback a number.
    type Phase = ReceiverPhase<&'static str, &'static str>;
    type Event = ReceiverEvent<u8, &'static str>;
    type Effect = ReceiverEffect<&'static str, &'static str, u8>;

    #[derive(Debug, PartialEq)]
    enum P {
        Polling(&'static str),
        Pushing(&'static str, &'static str),
        Stopped,
    }

    #[derive(Debug, PartialEq)]
    enum E {
        Create(u8),
        Install,
        Retire(&'static str),
        Discard(&'static str),
        Shutdown(&'static str, Option<&'static str>),
        RejectStopped,
    }

    fn phase_of(p: Phase) -> P {
        match p {
            ReceiverPhase::Polling { receiver } => P::Polling(receiver),
            ReceiverPhase::Pushing {
                receiver,
                subscription,
            } => P::Pushing(receiver, subscription),
            ReceiverPhase::Stopped => P::Stopped,
        }
    }

    fn effect_of(e: Effect) -> E {
        match e {
            ReceiverEffect::Create(f) => E::Create(f),
            ReceiverEffect::Install => E::Install,
            ReceiverEffect::Retire(s) => E::Retire(s),
            ReceiverEffect::Discard(s) => E::Discard(s),
            ReceiverEffect::Shutdown {
                receiver,
                subscription,
            } => E::Shutdown(receiver, subscription),
            ReceiverEffect::RejectStopped => E::RejectStopped,
        }
    }

    fn polling() -> Phase {
        ReceiverPhase::Polling { receiver: "r" }
    }

    fn pushing(sub: &'static str) -> Phase {
        ReceiverPhase::Pushing {
            receiver: "r",
            subscription: sub,
        }
    }

    fn step(phase: Phase, event: Event) -> (P, Vec<E>) {
        let (next, effects) = reduce(phase, event);
        (phase_of(next), effects.into_iter().map(effect_of).collect())
    }

    /// Every `(phase, event)` pair with its expected next phase and effects.
    fn table() -> Vec<(Phase, Event, P, Vec<E>)> {
        vec![
            (
                polling(),
                ReceiverEvent::Subscribe(1),
                P::Polling("r"),
                vec![E::Create(1)],
            ),
            (
                polling(),
                ReceiverEvent::Unsubscribe,
                P::Polling("r"),
                vec![],
            ),
            (
                polling(),
                ReceiverEvent::Subscribed("s1"),
                P::Pushing("r", "s1"),
                vec![E::Install],
            ),
            (
                polling(),
                ReceiverEvent::Stop,
                P::Stopped,
                vec![E::Shutdown("r", None)],
            ),
            (
                pushing("s1"),
                ReceiverEvent::Subscribe(2),
                P::Polling("r"),
                vec![E::Retire("s1"), E::Create(2)],
            ),
            (
                pushing("s1"),
                ReceiverEvent::Unsubscribe,
                P::Polling("r"),
                vec![E::Retire("s1")],
            ),
            (
                pushing("s1"),
                ReceiverEvent::Subscribed("s2"),
                P::Pushing("r", "s2"),
                vec![E::Retire("s1"), E::Install],
            ),
            (
                pushing("s1"),
                ReceiverEvent::Stop,
                P::Stopped,
                vec![E::Shutdown("r", Some("s1"))],
            ),
            (
                ReceiverPhase::Stopped,
                ReceiverEvent::Subscribe(3),
                P::Stopped,
                vec![E::RejectStopped],
            ),
            (
                ReceiverPhase::Stopped,
                ReceiverEvent::Unsubscribe,
                P::Stopped,
                vec![E::RejectStopped],
            ),
            (
                ReceiverPhase::Stopped,
                ReceiverEvent::Subscribed("s3"),
                P::Stopped,
                vec![E::Discard("s3")],
            ),
            (
                ReceiverPhase::Stopped,
                ReceiverEvent::Stop,
                P::Stopped,
                vec![],
            ),
        ]
    }

    fn phase_name(p: &Phase) -> &'static str {
        match p {
            ReceiverPhase::Polling { .. } => "Polling",
            ReceiverPhase::Pushing { .. } => "Pushing",
            ReceiverPhase::Stopped => "Stopped",
        }
    }

    fn event_name(e: &Event) -> &'static str {
        match e {
            ReceiverEvent::Subscribe(_) => "Subscribe",
            ReceiverEvent::Unsubscribe => "Unsubscribe",
            ReceiverEvent::Subscribed(_) => "Subscribed",
            ReceiverEvent::Stop => "Stop",
        }
    }

    #[test]
    fn reducer_table_covers_every_pair() {
        let rows = table();
        let pairs: std::collections::HashSet<_> = rows
            .iter()
            .map(|(phase, event, _, _)| (phase_name(phase), event_name(event)))
            .collect();
        assert_eq!(rows.len(), 3 * 4, "no duplicate rows");
        assert_eq!(pairs.len(), 3 * 4, "one row per (phase, event) pair");
        for (phase, event, want_phase, want_effects) in rows {
            assert_eq!(step(phase, event), (want_phase, want_effects));
        }
    }

    /// Every row that emits `Install` / `Retire` leaves a next phase whose
    /// accessor finds what the driver's `expect` relies on.
    #[test]
    fn effects_needing_the_next_phase_find_it() {
        let (mut installs, mut retires) = (0, 0);
        for (phase, event, _, _) in table() {
            let (mut next, effects) = reduce(phase, event);
            for effect in effects {
                match effect {
                    ReceiverEffect::Install => {
                        installs += 1;
                        assert!(next.pushing_mut().is_some());
                    }
                    ReceiverEffect::Retire(_) => {
                        retires += 1;
                        assert!(next.receiver_mut().is_some());
                    }
                    ReceiverEffect::Create(_)
                    | ReceiverEffect::Discard(_)
                    | ReceiverEffect::Shutdown { .. }
                    | ReceiverEffect::RejectStopped => {}
                }
            }
        }
        assert!(installs > 0 && retires > 0, "the table exercises both");
    }

    /// The read-only accessor finds the live receiver in both live phases;
    /// `TextureReceiver`'s getters fall back to defaults only once stopped.
    #[test]
    fn receiver_is_found_while_polling_or_pushing_and_gone_once_stopped() {
        assert_eq!(polling().receiver(), Some(&"r"));
        assert_eq!(pushing("s").receiver(), Some(&"r"));
        assert_eq!(Phase::Stopped.receiver(), None);
    }

    #[test]
    fn stop_while_pushing_hands_receiver_and_subscription_to_one_shutdown() {
        let (next, effects) = reduce::<_, _, u8>(pushing("s1"), ReceiverEvent::Stop);
        assert!(next.receiver().is_none());
        assert_eq!(
            effects.into_iter().map(effect_of).collect::<Vec<_>>(),
            vec![E::Shutdown("r", Some("s1"))]
        );
    }

    /// Test doubles for the teardown: both append to one shared call log.
    type Log = std::rc::Rc<std::cell::RefCell<Vec<&'static str>>>;

    struct FakeReceiver(Log);
    impl PushSource for FakeReceiver {
        fn clear_callback(&mut self) {
            self.0.borrow_mut().push("clear_callback");
        }
        fn destroy(&mut self) {
            self.0.borrow_mut().push("destroy");
        }
    }

    struct FakeSubscription(Log);
    impl Retirable for FakeSubscription {
        fn shut_down(&mut self) {
            self.0.borrow_mut().push("shut_down");
        }
    }

    #[test]
    fn retire_clears_the_callback_before_shutting_the_subscription_down() {
        let log = Log::default();
        retire(
            &mut FakeReceiver(log.clone()),
            FakeSubscription(log.clone()),
        );
        assert_eq!(*log.borrow(), vec!["clear_callback", "shut_down"]);
    }

    #[test]
    fn shutdown_retires_the_subscription_before_destroying_the_receiver() {
        let log = Log::default();
        shut_down_receiver(
            FakeReceiver(log.clone()),
            Some(FakeSubscription(log.clone())),
        );
        assert_eq!(
            *log.borrow(),
            vec!["clear_callback", "shut_down", "destroy"]
        );
    }

    #[test]
    fn shutdown_without_a_subscription_only_destroys() {
        let log = Log::default();
        shut_down_receiver::<_, FakeSubscription>(FakeReceiver(log.clone()), None);
        assert_eq!(*log.borrow(), vec!["destroy"]);
    }

    #[test]
    fn pending_cell_queues_while_open_and_refuses_after_close() {
        let cell = open_pending();
        assert!(admit_pending(&cell, 1));
        assert!(admit_pending(&cell, 2));
        assert!(take_pending(&cell, 1), "JS took handle 1");
        assert!(!take_pending(&cell, 1), "taken once only");
        assert_eq!(
            close_pending(&cell),
            vec![2],
            "close drains what JS never took"
        );
        // A push racing the teardown: the cell refuses it, so the pusher closes it.
        assert!(!admit_pending(&cell, 3));
        assert!(!take_pending(&cell, 2), "nothing is handed out after close");
        assert!(
            close_pending(&cell).is_empty(),
            "closing twice closes nothing twice"
        );
    }

    /// The push thread mirrors `frame_sink`: admit, or close a refused handle;
    /// every other handle plays a failed `tsfn.call`, which takes it back and
    /// closes it only if the take succeeds. Meanwhile the teardown closes the
    /// cell and closes what it drained. Every handle is closed exactly once.
    #[test]
    fn pending_cell_closes_every_handle_once_when_close_races_the_push_thread() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::Barrier;

        const ITERATIONS: usize = 500;
        const HANDLES: usize = 64;

        let mut interleaved = 0;
        for iteration in 0..ITERATIONS {
            let cell = open_pending();
            let closes: Arc<Vec<AtomicU32>> =
                Arc::new((0..HANDLES).map(|_| AtomicU32::new(0)).collect());
            let barrier = Arc::new(Barrier::new(2));
            let close = |closes: &[AtomicU32], handle: u64| {
                closes[handle as usize].fetch_add(1, Ordering::SeqCst);
            };

            let pusher = {
                let (cell, closes, barrier) =
                    (Arc::clone(&cell), Arc::clone(&closes), Arc::clone(&barrier));
                std::thread::spawn(move || {
                    let mut refused = 0;
                    barrier.wait();
                    for handle in 0..HANDLES as u64 {
                        if !admit_pending(&cell, handle) {
                            refused += 1;
                            close(&closes, handle);
                            continue;
                        }
                        let call_failed = handle % 2 == 1;
                        if call_failed && take_pending(&cell, handle) {
                            close(&closes, handle);
                        }
                    }
                    refused
                })
            };

            barrier.wait();
            // Vary where the close lands in the push sequence.
            for _ in 0..(iteration % 32) * 8 {
                std::hint::spin_loop();
            }
            let drained = close_pending(&cell);
            let drained_any = !drained.is_empty();
            for handle in drained {
                close(&closes, handle);
            }
            let refused: usize = pusher.join().unwrap();
            // The close landed mid-sequence: it drained handles the pusher had
            // admitted, and the pusher then met the closed cell.
            if drained_any && refused > 0 {
                interleaved += 1;
            }

            for (handle, count) in closes.iter().enumerate() {
                assert_eq!(
                    count.load(Ordering::SeqCst),
                    1,
                    "iteration {iteration}: handle {handle} closed a wrong number of times"
                );
            }
        }
        assert!(
            interleaved > 0,
            "the close never interleaved with the pushes; widen the spin range"
        );
    }
}
