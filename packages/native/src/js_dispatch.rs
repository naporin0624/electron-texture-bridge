//! What the Rust-written JS dispatchers in lib.rs (`preview_dispatch`,
//! `push_dispatch`) do with the arguments a ThreadsafeFunction hands them.
//! Each dispatcher is bound to its targets, so the argument count tells a
//! delivery apart from a detached / empty call.

use napi::ValueType;

/// `preview_dispatch(target, frame?)`: a frame is passed only while the tap
/// is attached.
pub fn preview_has_frame(arg_count: usize) -> bool {
    arg_count > 1
}

/// What `push_dispatch(onFrame, onError, frame?, error?)` does.
#[derive(Debug, PartialEq, Eq)]
pub enum PushCall {
    /// `(onFrame, onError, frame)`: call `onFrame(frame)`.
    Frame,
    /// `(onFrame, onError, undefined, error)`: call `onError(error)` if it is
    /// a function.
    Rejection,
    /// Fewer arguments: nothing to deliver.
    Nothing,
}

pub fn push_call(arg_count: usize) -> PushCall {
    if arg_count > 3 {
        return PushCall::Rejection;
    }
    if arg_count > 2 {
        return PushCall::Frame;
    }
    PushCall::Nothing
}

/// A rejection reaches `onError` only when one was given: an omitted
/// `onError` is bound as `undefined`.
pub fn rejection_reaches_on_error(on_error: ValueType) -> bool {
    on_error == ValueType::Function
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_delivers_only_when_a_frame_follows_the_target() {
        assert!(!preview_has_frame(0));
        assert!(!preview_has_frame(1));
        assert!(preview_has_frame(2));
        assert!(preview_has_frame(3));
    }

    #[test]
    fn push_with_a_frame_after_the_two_targets_calls_on_frame() {
        assert_eq!(push_call(3), PushCall::Frame);
    }

    #[test]
    fn push_with_an_error_after_the_frame_slot_calls_on_error() {
        assert_eq!(push_call(4), PushCall::Rejection);
        assert_eq!(push_call(5), PushCall::Rejection);
    }

    #[test]
    fn push_with_only_the_bound_targets_does_nothing() {
        assert_eq!(push_call(0), PushCall::Nothing);
        assert_eq!(push_call(1), PushCall::Nothing);
        assert_eq!(push_call(2), PushCall::Nothing);
    }

    #[test]
    fn rejection_reaches_on_error_only_when_it_is_a_function() {
        assert!(rejection_reaches_on_error(ValueType::Function));
        assert!(!rejection_reaches_on_error(ValueType::Undefined));
        assert!(!rejection_reaches_on_error(ValueType::Null));
        assert!(!rejection_reaches_on_error(ValueType::Object));
    }
}
