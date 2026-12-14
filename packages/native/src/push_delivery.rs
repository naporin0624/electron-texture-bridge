//! What a push sink does with one native event (`PushEvent`), on the platform's
//! push thread: queue a frame to JS, report a rejection, or release a handle
//! JS will never receive. The napi / FFI side effects sit behind `PushOutlet`
//! so the decisions are tested with a recording double; lib.rs's `PushSink`
//! implements it with the push ThreadsafeFunction.
//!
//! `deliver` is the `push` action of specs/texture_receiver_push.qnt
//! (`pushFrame`): admit into the pending cell, queue, and on a failed queue
//! take the handle back out before closing it.

use crate::push_rejection::{PushRejection, RejectionGate};
use crate::receiver_phase::{admit_pending, take_pending, SharedPending};

/// A frame that carries the native handle JS will own once it is delivered.
pub trait PushedFrame {
    fn handle(&self) -> u64;
}

/// The side effects of one push sink.
pub trait PushOutlet<F> {
    /// Queue `frame` for the JS thread. `false` when it was not queued.
    fn queue_frame(&self, frame: F) -> bool;
    /// Log `rejection` and queue it for `onError` (best-effort).
    fn report_rejection(&self, rejection: PushRejection);
    /// Release a handle JS will never receive.
    fn close_handle(&self, handle: u64);
}

/// Handle one staged frame. `described` is `Err(handle)` when the frame
/// cannot be described to Electron (an unsupported pixel format): its handle
/// is released and the drop is reported. A described frame re-arms the
/// rejection gate, then is admitted into `pending` and queued; a frame the
/// retired subscription (closed cell) or a failed queue cannot hand to JS has
/// its handle released exactly once.
pub fn deliver<F: PushedFrame>(
    described: Result<F, u64>,
    pending: &SharedPending,
    gate: &RejectionGate,
    outlet: &impl PushOutlet<F>,
) {
    let frame = match described {
        Ok(frame) => frame,
        Err(handle) => {
            outlet.close_handle(handle);
            reject(PushRejection::UnsupportedPixelFormat, gate, outlet);
            return;
        }
    };
    gate.delivered();
    let handle = frame.handle();
    if !admit_pending(pending, handle) {
        // The subscription was retired while this frame was staged.
        outlet.close_handle(handle);
        return;
    }
    if !outlet.queue_frame(frame) && take_pending(pending, handle) {
        outlet.close_handle(handle);
    }
}

/// Report a dropped frame once per state change (`RejectionGate`).
pub fn reject<F>(rejection: PushRejection, gate: &RejectionGate, outlet: &impl PushOutlet<F>) {
    if gate.should_report(rejection) {
        outlet.report_rejection(rejection);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::receiver_phase::{close_pending, open_pending};
    use std::cell::RefCell;

    #[derive(Debug, PartialEq)]
    struct Frame(u64);

    impl PushedFrame for Frame {
        fn handle(&self) -> u64 {
            self.0
        }
    }

    /// Records every side effect; `queue_ok` decides what `queue_frame` returns
    /// and `on_queue` runs inside it (e.g. JS taking the handle first).
    struct Recorder<'a> {
        queue_ok: bool,
        on_queue: Box<dyn Fn() + 'a>,
        queued: RefCell<Vec<u64>>,
        reported: RefCell<Vec<PushRejection>>,
        closed: RefCell<Vec<u64>>,
    }

    impl<'a> Recorder<'a> {
        fn new(queue_ok: bool) -> Self {
            Self::with_on_queue(queue_ok, || {})
        }

        fn with_on_queue(queue_ok: bool, on_queue: impl Fn() + 'a) -> Self {
            Self {
                queue_ok,
                on_queue: Box::new(on_queue),
                queued: RefCell::new(Vec::new()),
                reported: RefCell::new(Vec::new()),
                closed: RefCell::new(Vec::new()),
            }
        }
    }

    impl PushOutlet<Frame> for Recorder<'_> {
        fn queue_frame(&self, frame: Frame) -> bool {
            (self.on_queue)();
            if self.queue_ok {
                self.queued.borrow_mut().push(frame.0);
            }
            self.queue_ok
        }

        fn report_rejection(&self, rejection: PushRejection) {
            self.reported.borrow_mut().push(rejection);
        }

        fn close_handle(&self, handle: u64) {
            self.closed.borrow_mut().push(handle);
        }
    }

    #[test]
    fn a_queued_frame_stays_pending_and_is_not_closed() {
        let pending = open_pending();
        let outlet = Recorder::new(true);
        deliver(Ok(Frame(7)), &pending, &RejectionGate::new(), &outlet);
        assert_eq!(*outlet.queued.borrow(), vec![7]);
        assert!(outlet.closed.borrow().is_empty());
        assert!(outlet.reported.borrow().is_empty());
        assert!(take_pending(&pending, 7), "JS owns it once dispatched");
    }

    #[test]
    fn a_frame_for_a_retired_subscription_is_closed_without_queueing() {
        let pending = open_pending();
        close_pending(&pending);
        let outlet = Recorder::new(true);
        deliver(Ok(Frame(7)), &pending, &RejectionGate::new(), &outlet);
        assert!(outlet.queued.borrow().is_empty());
        assert_eq!(*outlet.closed.borrow(), vec![7]);
    }

    #[test]
    fn a_frame_that_fails_to_queue_is_taken_back_and_closed() {
        let pending = open_pending();
        let outlet = Recorder::new(false);
        deliver(Ok(Frame(7)), &pending, &RejectionGate::new(), &outlet);
        assert_eq!(*outlet.closed.borrow(), vec![7]);
        assert!(!take_pending(&pending, 7), "no longer pending");
    }

    #[test]
    fn a_failed_queue_does_not_close_a_handle_someone_else_already_took() {
        let pending = open_pending();
        let taken = RefCell::new(false);
        let outlet = Recorder::with_on_queue(false, || {
            *taken.borrow_mut() = take_pending(&pending, 7);
        });
        deliver(Ok(Frame(7)), &pending, &RejectionGate::new(), &outlet);
        assert!(*taken.borrow(), "the handle was pending while queueing");
        assert!(
            outlet.closed.borrow().is_empty(),
            "whoever took it owns it; closing here would close it twice"
        );
    }

    #[test]
    fn an_undescribable_frame_is_closed_and_reported() {
        let pending = open_pending();
        let outlet = Recorder::new(true);
        deliver::<Frame>(Err(9), &pending, &RejectionGate::new(), &outlet);
        assert_eq!(*outlet.closed.borrow(), vec![9]);
        assert_eq!(
            *outlet.reported.borrow(),
            vec![PushRejection::UnsupportedPixelFormat]
        );
        assert!(outlet.queued.borrow().is_empty());
        assert!(!take_pending(&pending, 9), "never admitted");
    }

    #[test]
    fn repeated_undescribable_frames_are_reported_once_but_all_closed() {
        let pending = open_pending();
        let gate = RejectionGate::new();
        let outlet = Recorder::new(true);
        deliver::<Frame>(Err(1), &pending, &gate, &outlet);
        deliver::<Frame>(Err(2), &pending, &gate, &outlet);
        assert_eq!(*outlet.closed.borrow(), vec![1, 2]);
        assert_eq!(outlet.reported.borrow().len(), 1);
    }

    #[test]
    fn a_delivered_frame_re_arms_the_rejection_report() {
        let pending = open_pending();
        let gate = RejectionGate::new();
        let outlet = Recorder::new(true);
        deliver::<Frame>(Err(1), &pending, &gate, &outlet);
        deliver(Ok(Frame(2)), &pending, &gate, &outlet);
        deliver::<Frame>(Err(3), &pending, &gate, &outlet);
        assert_eq!(outlet.reported.borrow().len(), 2);
    }

    #[test]
    fn a_frame_that_fails_to_queue_still_re_arms_the_rejection_report() {
        let pending = open_pending();
        let gate = RejectionGate::new();
        let outlet = Recorder::new(false);
        deliver::<Frame>(Err(1), &pending, &gate, &outlet);
        deliver(Ok(Frame(2)), &pending, &gate, &outlet);
        deliver::<Frame>(Err(3), &pending, &gate, &outlet);
        assert_eq!(outlet.reported.borrow().len(), 2);
    }

    #[test]
    fn reject_reports_the_first_rejection_and_a_change_of_reason() {
        let gate = RejectionGate::new();
        let outlet = Recorder::new(true);
        reject(PushRejection::CopyFailed, &gate, &outlet);
        reject(PushRejection::CopyFailed, &gate, &outlet);
        reject(PushRejection::UnsupportedPixelFormat, &gate, &outlet);
        assert_eq!(
            *outlet.reported.borrow(),
            vec![
                PushRejection::CopyFailed,
                PushRejection::UnsupportedPixelFormat
            ]
        );
    }
}
