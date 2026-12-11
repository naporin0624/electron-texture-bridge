//! `TextureReceiver`'s push lifecycle as a pure reducer, and the pending-handle
//! cell it shares with the native push thread. Modeled by
//! `specs/texture_receiver_push.qnt` (same phase / effect names).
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

    #[test]
    fn reducer_table_covers_every_pair() {
        let rows: Vec<(Phase, Event, P, Vec<E>)> = vec![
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
        ];
        for (phase, event, want_phase, want_effects) in rows {
            assert_eq!(step(phase, event), (want_phase, want_effects));
        }
    }

    /// Every row that emits `Install` / `Retire` leaves a next phase whose
    /// accessor finds what the driver's `expect` relies on.
    #[test]
    fn effects_needing_the_next_phase_find_it() {
        let cases: Vec<(Phase, Event)> = vec![
            (polling(), ReceiverEvent::Subscribed("s1")),
            (pushing("s1"), ReceiverEvent::Subscribed("s2")),
            (pushing("s1"), ReceiverEvent::Subscribe(1)),
            (pushing("s1"), ReceiverEvent::Unsubscribe),
        ];
        for (phase, event) in cases {
            let (mut next, effects) = reduce(phase, event);
            for effect in effects {
                match effect {
                    ReceiverEffect::Install => assert!(next.pushing_mut().is_some()),
                    ReceiverEffect::Retire(_) => assert!(next.receiver_mut().is_some()),
                    ReceiverEffect::Create(_)
                    | ReceiverEffect::Discard(_)
                    | ReceiverEffect::Shutdown { .. }
                    | ReceiverEffect::RejectStopped => {}
                }
            }
        }
    }

    #[test]
    fn shutdown_retires_before_destroy_in_one_effect() {
        let (next, effects) = reduce::<_, _, u8>(pushing("s1"), ReceiverEvent::Stop);
        assert!(next.receiver().is_none());
        assert_eq!(
            effects.len(),
            1,
            "retire and destroy travel together, retire first"
        );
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

    #[test]
    fn pending_cell_handles_a_push_from_another_thread_after_close() {
        let cell = open_pending();
        assert!(admit_pending(&cell, 7));
        let drained = close_pending(&cell);
        let pusher = {
            let cell = Arc::clone(&cell);
            std::thread::spawn(move || admit_pending(&cell, 8))
        };
        assert!(
            !pusher.join().unwrap(),
            "late push must close its own handle"
        );
        assert_eq!(drained, vec![7]);
    }
}
