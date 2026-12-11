//! Bound on preview frames in transit from a native thread to the JS thread.

use std::sync::atomic::{AtomicUsize, Ordering};

/// Counts preview frames handed to the ThreadsafeFunction but not yet run on
/// the JS thread, and refuses new ones past `cap`.
///
/// It replaces Node's own `max_queue_size`: when that queue is full,
/// `napi_call_threadsafe_function` returns `napi_queue_full` without taking
/// the payload, and napi-rs 2 has already leaked it with `Box::into_raw` — a
/// whole preview buffer per dropped frame, exactly when the JS thread is
/// already struggling. With the gate the frame is refused before anything is
/// allocated or queued, and Node's queue is left unbounded so it never
/// reports `queue_full`.
pub struct PreviewGate {
    pending: AtomicUsize,
    cap: usize,
}

impl PreviewGate {
    pub const fn new(cap: usize) -> Self {
        Self {
            pending: AtomicUsize::new(0),
            cap,
        }
    }

    /// Reserve a slot for one frame. `false` means drop the frame.
    pub fn try_acquire(&self) -> bool {
        self.pending
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < self.cap).then_some(n + 1)
            })
            .is_ok()
    }

    /// Return a slot: the frame ran on the JS thread, or was never queued.
    pub fn release(&self) {
        let _ = self
            .pending
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| n.checked_sub(1));
    }

    /// Hand one frame to `queue` if a slot is free. `queue` returns whether
    /// the frame was queued; a frame it could not queue gives its slot back so
    /// the count stays honest. A full gate drops the frame without calling
    /// `queue` (nothing is copied or allocated).
    pub fn send(&self, queue: impl FnOnce() -> bool) {
        if !self.try_acquire() {
            return;
        }
        if !queue() {
            self.release();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn send_queues_while_a_slot_is_free_and_keeps_it() {
        let gate = PreviewGate::new(1);
        let mut calls = 0;
        gate.send(|| {
            calls += 1;
            true
        });
        assert_eq!(calls, 1);
        assert!(!gate.try_acquire(), "a queued frame holds its slot");
    }

    #[test]
    fn send_on_a_full_gate_drops_the_frame_without_queueing() {
        let gate = PreviewGate::new(1);
        assert!(gate.try_acquire());
        let mut calls = 0;
        gate.send(|| {
            calls += 1;
            true
        });
        assert_eq!(calls, 0);
    }

    #[test]
    fn send_gives_the_slot_back_when_queueing_fails() {
        let gate = PreviewGate::new(1);
        gate.send(|| false);
        assert!(
            gate.try_acquire(),
            "a frame that was not queued frees its slot"
        );
    }

    #[test]
    fn admits_up_to_cap_then_refuses() {
        let gate = PreviewGate::new(2);
        assert!(gate.try_acquire());
        assert!(gate.try_acquire());
        assert!(
            !gate.try_acquire(),
            "a third frame in transit must be refused"
        );
    }

    #[test]
    fn release_makes_room_again() {
        let gate = PreviewGate::new(2);
        assert!(gate.try_acquire());
        assert!(gate.try_acquire());
        gate.release();
        assert!(gate.try_acquire());
        assert!(!gate.try_acquire());
    }

    #[test]
    fn release_without_acquire_never_underflows() {
        let gate = PreviewGate::new(1);
        gate.release();
        assert!(gate.try_acquire());
        assert!(
            !gate.try_acquire(),
            "a stray release must not grant extra capacity"
        );
    }

    #[test]
    fn concurrent_producers_never_exceed_cap() {
        let gate = Arc::new(PreviewGate::new(2));
        let in_transit = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let (gate, in_transit, max_seen) =
                    (gate.clone(), in_transit.clone(), max_seen.clone());
                std::thread::spawn(move || {
                    use std::sync::atomic::Ordering::SeqCst;
                    for _ in 0..20_000 {
                        if !gate.try_acquire() {
                            continue;
                        }
                        let now = in_transit.fetch_add(1, SeqCst) + 1;
                        max_seen.fetch_max(now, SeqCst);
                        in_transit.fetch_sub(1, SeqCst);
                        gate.release();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert!(max_seen.load(std::sync::atomic::Ordering::SeqCst) <= 2);
    }
}
