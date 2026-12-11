//! `TextureSender`'s lifecycle and preview tap as a pure reducer, and the
//! `TapCell` that turns deliveries still queued for a detached tap into
//! no-ops. Modeled by `specs/texture_sender_preview.qnt`: `Live` / `Stopped`
//! have the same names; the spec's `rustTap` is `TapSlot::On`, its
//! `detached` set is the taps whose `TapCell` is `Detached`, and its
//! `gcDrop` is `Drop` dispatching `Stop`.
//!
//! Generic over the native sender `S`, the preview tap `T`, the JS callback
//! `F` and the native sink `K`, so the transitions are tested without FFI.

use std::sync::{Arc, Mutex, MutexGuard};

/// The preview tap of a live sender.
pub enum TapSlot<T> {
    Off,
    On(T),
}

/// The sender's lifecycle. The tap exists only next to a live sender.
pub enum SenderPhase<S, T> {
    Live { sender: S, tap: TapSlot<T> },
    Stopped,
}

pub enum SenderEvent<F, T, K> {
    /// `setPreview(maxWidth, maxHeight, callback)`.
    Enable {
        max_width: u32,
        max_height: u32,
        callback: F,
    },
    /// `setPreview(_, _, null)`.
    Disable,
    /// Follow-up of `Create`: the tap and native sink the driver built.
    Created {
        max_width: u32,
        max_height: u32,
        tap: T,
        sink: K,
    },
    /// Follow-up of `Install`: the native side now invokes `T`'s sink.
    Installed(T),
    /// Follow-up of `Install`: the platform refused the sink. The driver has
    /// already cleared the native sink, so neither tap is invoked any more.
    Refused { tap: T, reason: String },
    /// Follow-up of `Clear`: the native side no longer invokes any sink.
    Cleared,
    /// `stop()` and `Drop`.
    Stop,
}

/// Effects, run by the driver in order after the next phase is stored.
pub enum SenderEffect<S, T, F, K> {
    /// Build a tap and sink for `F`; the driver dispatches `Created`.
    Create {
        max_width: u32,
        max_height: u32,
        callback: F,
    },
    /// Hand `sink` to the next phase's sender (clearing it again on failure),
    /// then dispatch `Installed(tap)` or `Refused`.
    Install {
        max_width: u32,
        max_height: u32,
        tap: T,
        sink: K,
    },
    /// Clear the next phase's sender's sink, then dispatch `Cleared`.
    Clear,
    /// The native side no longer invokes this tap's sink: detach it.
    Detach(T),
    /// Destroy `sender` (a barrier), then detach `tap` (if any).
    Shutdown { sender: S, tap: Option<T> },
    /// The platform refused the preview: report `reason`.
    Fail(String),
    /// `setPreview` with a zero bound.
    RejectInvalidSize,
    /// The call reached a stopped sender.
    RejectStopped,
}

pub type SenderStep<S, T, F, K> = (SenderPhase<S, T>, Vec<SenderEffect<S, T, F, K>>);

/// Detach the tap a live sender held, if any.
fn detach_slot<S, T, F, K>(tap: TapSlot<T>) -> Vec<SenderEffect<S, T, F, K>> {
    match tap {
        TapSlot::Off => vec![],
        TapSlot::On(tap) => vec![SenderEffect::Detach(tap)],
    }
}

pub fn reduce<S, T, F, K>(
    phase: SenderPhase<S, T>,
    event: SenderEvent<F, T, K>,
) -> SenderStep<S, T, F, K> {
    use SenderEffect as Fx;
    use SenderEvent as Ev;
    use SenderPhase::{Live, Stopped};
    match (phase, event) {
        (
            Live { sender, tap },
            Ev::Enable {
                max_width,
                max_height,
                callback,
            },
        ) => {
            let effect = if max_width == 0 || max_height == 0 {
                Fx::RejectInvalidSize
            } else {
                Fx::Create {
                    max_width,
                    max_height,
                    callback,
                }
            };
            (Live { sender, tap }, vec![effect])
        }
        (Live { sender, tap }, Ev::Disable) => (Live { sender, tap }, vec![Fx::Clear]),
        (
            Live { sender, tap },
            Ev::Created {
                max_width,
                max_height,
                tap: new,
                sink,
            },
        ) => (
            Live { sender, tap },
            vec![Fx::Install {
                max_width,
                max_height,
                tap: new,
                sink,
            }],
        ),
        // The new sink replaced the old one under the platform's barrier, so
        // the old tap is no longer invoked.
        (Live { sender, tap }, Ev::Installed(new)) => (
            Live {
                sender,
                tap: TapSlot::On(new),
            },
            detach_slot(tap),
        ),
        (Live { sender, tap }, Ev::Refused { tap: new, reason }) => {
            let mut effects = detach_slot(tap);
            effects.extend([Fx::Detach(new), Fx::Fail(reason)]);
            (
                Live {
                    sender,
                    tap: TapSlot::Off,
                },
                effects,
            )
        }
        (Live { sender, tap }, Ev::Cleared) => (
            Live {
                sender,
                tap: TapSlot::Off,
            },
            detach_slot(tap),
        ),
        (Live { sender, tap }, Ev::Stop) => {
            let tap = match tap {
                TapSlot::Off => None,
                TapSlot::On(tap) => Some(tap),
            };
            (Stopped, vec![Fx::Shutdown { sender, tap }])
        }
        (Stopped, Ev::Enable { .. }) | (Stopped, Ev::Disable) => (Stopped, vec![Fx::RejectStopped]),
        // Follow-ups cannot reach `Stopped` (their effect runs right after the
        // phase it read is stored), but a tap that arrives anyway is detached:
        // the sender that could invoke it is gone.
        (Stopped, Ev::Created { tap, .. }) | (Stopped, Ev::Installed(tap)) => {
            (Stopped, vec![Fx::Detach(tap)])
        }
        (Stopped, Ev::Refused { tap, reason }) => {
            (Stopped, vec![Fx::Detach(tap), Fx::Fail(reason)])
        }
        (Stopped, Ev::Cleared) | (Stopped, Ev::Stop) => (Stopped, vec![]),
    }
}

impl<S, T> SenderPhase<S, T> {
    /// The sender, while it is alive. Locates; decides nothing.
    pub fn sender(&self) -> Option<&S> {
        match self {
            SenderPhase::Live { sender, .. } => Some(sender),
            SenderPhase::Stopped => None,
        }
    }

    pub fn sender_mut(&mut self) -> Option<&mut S> {
        match self {
            SenderPhase::Live { sender, .. } => Some(sender),
            SenderPhase::Stopped => None,
        }
    }
}

/// The native sender as the preview tap and the teardown see it.
pub trait PreviewNative<K> {
    /// Make the native side invoke `sink`. On success the previous sink is no
    /// longer running (the platform swaps it under its preview barrier).
    fn install_preview(&mut self, max_width: u32, max_height: u32, sink: K) -> Result<(), String>;
    /// Stop invoking any sink. Returns only once none is running.
    fn clear_preview(&mut self) -> Result<(), String>;
}

/// Release the native sender: destroy the handle (a barrier), then free the
/// sink box.
pub trait Destroyable {
    fn destroy(self);
}

/// Stop delivering to a tap's callback.
pub trait Detachable {
    fn detach(self);
}

/// `Install`: hand `sink` to the sender. A refusal clears the native sink so
/// that neither the old nor the new tap is invoked afterwards.
pub fn install_tap<S: PreviewNative<K>, K>(
    sender: &mut S,
    max_width: u32,
    max_height: u32,
    sink: K,
) -> Result<(), String> {
    let result = sender.install_preview(max_width, max_height, sink);
    if result.is_err() {
        // Leave the tap off rather than half-replaced: the platform setters
        // may refuse without touching the installed sink.
        let _ = sender.clear_preview();
    }
    result
}

/// `Shutdown`: destroy the sender, then detach its tap.
pub fn shut_down_sender<S: Destroyable, T: Detachable>(sender: S, tap: Option<T>) {
    sender.destroy();
    if let Some(tap) = tap {
        tap.detach();
    }
}

/// Whether a tap's queued deliveries still reach the user callback. Shared
/// between the tap (which detaches it) and its TSFN callback (which reads it).
pub enum TapCell {
    Attached,
    Detached,
}

pub type SharedTapCell = Arc<Mutex<TapCell>>;

pub fn attached_cell() -> SharedTapCell {
    Arc::new(Mutex::new(TapCell::Attached))
}

fn lock(cell: &SharedTapCell) -> MutexGuard<'_, TapCell> {
    cell.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Switch the cell to `Detached`. Idempotent.
pub fn detach_cell(cell: &SharedTapCell) {
    *lock(cell) = TapCell::Detached;
}

/// Whether a delivery for this tap should reach the user callback.
pub fn is_attached(cell: &SharedTapCell) -> bool {
    match *lock(cell) {
        TapCell::Attached => true,
        TapCell::Detached => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashSet;
    use std::rc::Rc;

    /// Test doubles: the sender, taps and sinks are labels, the callback a number.
    type Phase = SenderPhase<&'static str, &'static str>;
    type Event = SenderEvent<u8, &'static str, &'static str>;
    type Effect = SenderEffect<&'static str, &'static str, u8, &'static str>;

    #[derive(Debug, PartialEq)]
    enum P {
        Off,
        On(&'static str),
        Stopped,
    }

    #[derive(Debug, PartialEq)]
    enum E {
        Create(u32, u32, u8),
        Install(u32, u32, &'static str, &'static str),
        Clear,
        Detach(&'static str),
        Shutdown(&'static str, Option<&'static str>),
        Fail(String),
        RejectInvalidSize,
        RejectStopped,
    }

    fn phase_of(p: Phase) -> P {
        match p {
            SenderPhase::Live {
                tap: TapSlot::Off, ..
            } => P::Off,
            SenderPhase::Live {
                tap: TapSlot::On(tap),
                ..
            } => P::On(tap),
            SenderPhase::Stopped => P::Stopped,
        }
    }

    fn effect_of(e: Effect) -> E {
        match e {
            SenderEffect::Create {
                max_width,
                max_height,
                callback,
            } => E::Create(max_width, max_height, callback),
            SenderEffect::Install {
                max_width,
                max_height,
                tap,
                sink,
            } => E::Install(max_width, max_height, tap, sink),
            SenderEffect::Clear => E::Clear,
            SenderEffect::Detach(tap) => E::Detach(tap),
            SenderEffect::Shutdown { sender, tap } => E::Shutdown(sender, tap),
            SenderEffect::Fail(reason) => E::Fail(reason),
            SenderEffect::RejectInvalidSize => E::RejectInvalidSize,
            SenderEffect::RejectStopped => E::RejectStopped,
        }
    }

    fn off() -> Phase {
        SenderPhase::Live {
            sender: "s",
            tap: TapSlot::Off,
        }
    }

    fn on(tap: &'static str) -> Phase {
        SenderPhase::Live {
            sender: "s",
            tap: TapSlot::On(tap),
        }
    }

    fn enable(w: u32, h: u32) -> Event {
        SenderEvent::Enable {
            max_width: w,
            max_height: h,
            callback: 1,
        }
    }

    fn created() -> Event {
        SenderEvent::Created {
            max_width: 384,
            max_height: 216,
            tap: "new",
            sink: "k",
        }
    }

    fn refused() -> Event {
        SenderEvent::Refused {
            tap: "new",
            reason: "Invalid preview size".into(),
        }
    }

    fn fail() -> E {
        E::Fail("Invalid preview size".into())
    }

    fn step(phase: Phase, event: Event) -> (P, Vec<E>) {
        let (next, effects) = reduce(phase, event);
        (phase_of(next), effects.into_iter().map(effect_of).collect())
    }

    fn label(phase: &Phase) -> &'static str {
        match phase {
            SenderPhase::Live {
                tap: TapSlot::Off, ..
            } => "off",
            SenderPhase::Live {
                tap: TapSlot::On(_),
                ..
            } => "on",
            SenderPhase::Stopped => "stopped",
        }
    }

    fn event_label(event: &Event) -> &'static str {
        match event {
            SenderEvent::Enable { .. } => "enable",
            SenderEvent::Disable => "disable",
            SenderEvent::Created { .. } => "created",
            SenderEvent::Installed(_) => "installed",
            SenderEvent::Refused { .. } => "refused",
            SenderEvent::Cleared => "cleared",
            SenderEvent::Stop => "stop",
        }
    }

    /// Every `(phase, event)` pair with its expected next phase and effects.
    /// `Enable` appears twice per phase: with a valid and a zero bound.
    fn table() -> Vec<(Phase, Event, P, Vec<E>)> {
        vec![
            (
                off(),
                enable(384, 216),
                P::Off,
                vec![E::Create(384, 216, 1)],
            ),
            (off(), enable(0, 216), P::Off, vec![E::RejectInvalidSize]),
            (off(), SenderEvent::Disable, P::Off, vec![E::Clear]),
            (
                off(),
                created(),
                P::Off,
                vec![E::Install(384, 216, "new", "k")],
            ),
            (off(), SenderEvent::Installed("new"), P::On("new"), vec![]),
            (off(), refused(), P::Off, vec![E::Detach("new"), fail()]),
            (off(), SenderEvent::Cleared, P::Off, vec![]),
            (
                off(),
                SenderEvent::Stop,
                P::Stopped,
                vec![E::Shutdown("s", None)],
            ),
            (
                on("old"),
                enable(384, 216),
                P::On("old"),
                vec![E::Create(384, 216, 1)],
            ),
            (
                on("old"),
                enable(384, 0),
                P::On("old"),
                vec![E::RejectInvalidSize],
            ),
            (
                on("old"),
                SenderEvent::Disable,
                P::On("old"),
                vec![E::Clear],
            ),
            (
                on("old"),
                created(),
                P::On("old"),
                vec![E::Install(384, 216, "new", "k")],
            ),
            (
                on("old"),
                SenderEvent::Installed("new"),
                P::On("new"),
                vec![E::Detach("old")],
            ),
            (
                on("old"),
                refused(),
                P::Off,
                vec![E::Detach("old"), E::Detach("new"), fail()],
            ),
            (
                on("old"),
                SenderEvent::Cleared,
                P::Off,
                vec![E::Detach("old")],
            ),
            (
                on("old"),
                SenderEvent::Stop,
                P::Stopped,
                vec![E::Shutdown("s", Some("old"))],
            ),
            (
                SenderPhase::Stopped,
                enable(384, 216),
                P::Stopped,
                vec![E::RejectStopped],
            ),
            (
                SenderPhase::Stopped,
                enable(0, 0),
                P::Stopped,
                vec![E::RejectStopped],
            ),
            (
                SenderPhase::Stopped,
                SenderEvent::Disable,
                P::Stopped,
                vec![E::RejectStopped],
            ),
            (
                SenderPhase::Stopped,
                created(),
                P::Stopped,
                vec![E::Detach("new")],
            ),
            (
                SenderPhase::Stopped,
                SenderEvent::Installed("new"),
                P::Stopped,
                vec![E::Detach("new")],
            ),
            (
                SenderPhase::Stopped,
                refused(),
                P::Stopped,
                vec![E::Detach("new"), fail()],
            ),
            (
                SenderPhase::Stopped,
                SenderEvent::Cleared,
                P::Stopped,
                vec![],
            ),
            (SenderPhase::Stopped, SenderEvent::Stop, P::Stopped, vec![]),
        ]
    }

    #[test]
    fn reducer_table_covers_every_pair() {
        let rows = table();
        assert_eq!(rows.len(), 3 * 8);
        let pairs: HashSet<(&str, &str)> = rows
            .iter()
            .map(|(phase, event, _, _)| (label(phase), event_label(event)))
            .collect();
        assert_eq!(pairs.len(), 3 * 7);
    }

    #[test]
    fn reducer_matches_the_table() {
        for (phase, event, next, effects) in table() {
            let row = format!("{} + {}", label(&phase), event_label(&event));
            assert_eq!(step(phase, event), (next, effects), "{row}");
        }
    }

    #[test]
    fn effects_needing_the_next_phase_find_its_sender() {
        let (mut seen_install, mut seen_clear) = (false, false);
        for (phase, event, _, _) in table() {
            let (mut next, effects) = reduce(phase, event);
            for effect in &effects {
                let needs_sender = match effect {
                    SenderEffect::Install { .. } => {
                        seen_install = true;
                        true
                    }
                    SenderEffect::Clear => {
                        seen_clear = true;
                        true
                    }
                    SenderEffect::Create { .. }
                    | SenderEffect::Detach(_)
                    | SenderEffect::Shutdown { .. }
                    | SenderEffect::Fail(_)
                    | SenderEffect::RejectInvalidSize
                    | SenderEffect::RejectStopped => false,
                };
                if needs_sender {
                    assert!(next.sender().is_some());
                    assert!(next.sender_mut().is_some());
                }
            }
        }
        assert!(seen_install && seen_clear);
    }

    #[test]
    fn stopped_has_no_sender() {
        let mut phase: Phase = SenderPhase::Stopped;
        assert!(phase.sender().is_none());
        assert!(phase.sender_mut().is_none());
    }

    type Log = Rc<RefCell<Vec<String>>>;

    struct FakeSender {
        log: Log,
        refuse: bool,
    }

    impl PreviewNative<&'static str> for FakeSender {
        fn install_preview(
            &mut self,
            max_width: u32,
            max_height: u32,
            sink: &'static str,
        ) -> Result<(), String> {
            self.log
                .borrow_mut()
                .push(format!("install {max_width}x{max_height} {sink}"));
            if self.refuse {
                Err("refused".into())
            } else {
                Ok(())
            }
        }

        fn clear_preview(&mut self) -> Result<(), String> {
            self.log.borrow_mut().push("clear".into());
            Ok(())
        }
    }

    impl Destroyable for FakeSender {
        fn destroy(self) {
            self.log.borrow_mut().push("destroy".into());
        }
    }

    struct FakeTap {
        log: Log,
        name: &'static str,
    }

    impl Detachable for FakeTap {
        fn detach(self) {
            self.log.borrow_mut().push(format!("detach {}", self.name));
        }
    }

    fn fake(refuse: bool) -> (FakeSender, Log) {
        let log: Log = Rc::default();
        (
            FakeSender {
                log: log.clone(),
                refuse,
            },
            log,
        )
    }

    #[test]
    fn install_tap_hands_the_sink_over() {
        let (mut sender, log) = fake(false);
        assert_eq!(install_tap(&mut sender, 384, 216, "k"), Ok(()));
        assert_eq!(*log.borrow(), ["install 384x216 k"]);
    }

    #[test]
    fn a_refused_install_clears_the_native_sink() {
        let (mut sender, log) = fake(true);
        assert_eq!(
            install_tap(&mut sender, 384, 216, "k"),
            Err("refused".to_string())
        );
        assert_eq!(*log.borrow(), ["install 384x216 k", "clear"]);
    }

    #[test]
    fn shutdown_destroys_the_sender_before_detaching_the_tap() {
        let (sender, log) = fake(false);
        let tap = FakeTap {
            log: log.clone(),
            name: "t",
        };
        shut_down_sender(sender, Some(tap));
        assert_eq!(*log.borrow(), ["destroy", "detach t"]);
    }

    #[test]
    fn shutdown_without_a_tap_only_destroys() {
        let (sender, log) = fake(false);
        shut_down_sender::<_, FakeTap>(sender, None);
        assert_eq!(*log.borrow(), ["destroy"]);
    }

    #[test]
    fn tap_cell_starts_attached_and_detaches_idempotently() {
        let cell = attached_cell();
        assert!(is_attached(&cell));
        detach_cell(&cell);
        assert!(!is_attached(&cell));
        detach_cell(&cell);
        assert!(!is_attached(&cell));
    }

    /// A delivery racing the detach is either delivered (it read `Attached`
    /// first) or skipped, exactly once, and nothing is delivered after a
    /// delivery has been skipped.
    #[test]
    fn deliveries_racing_detach_are_delivered_or_skipped_exactly_once() {
        const ITERATIONS: usize = 500;
        const DELIVERIES: usize = 64;
        for i in 0..ITERATIONS {
            let cell = attached_cell();
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let reader = {
                let cell = cell.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    (0..DELIVERIES)
                        .map(|_| is_attached(&cell))
                        .collect::<Vec<_>>()
                })
            };
            barrier.wait();
            for _ in 0..(i % 64) * 4 {
                std::hint::spin_loop();
            }
            detach_cell(&cell);
            let outcomes = reader.join().expect("reader thread");
            assert_eq!(outcomes.len(), DELIVERIES);
            let first_skip = outcomes.iter().position(|&delivered| !delivered);
            if let Some(skip) = first_skip {
                assert!(
                    outcomes[skip..].iter().all(|&delivered| !delivered),
                    "a delivery reached the callback after one was skipped"
                );
            }
            assert!(!is_attached(&cell));
        }
    }
}
