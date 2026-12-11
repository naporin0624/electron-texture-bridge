//! Why the native push path dropped a frame instead of handing it to
//! `onSharedTexture`, and the gate that reports each reason to JS once per
//! state change rather than once per frame (#220).

/// A frame the push path staged (or tried to) but could not deliver. The
/// discriminants are the non-zero `status` values the C bridges pass to their
/// frame callbacks (`spout_bridge.cpp`, `syphon_bridge.h`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushRejection {
    /// The sender's pixel format cannot be imported by Electron.
    UnsupportedPixelFormat = 1,
    /// The sender's multisampled texture is in a format the device cannot
    /// resolve.
    UnresolvableMultisample = 2,
    /// Staging the frame failed on the GPU (ring allocation, encoding or the
    /// copy itself).
    CopyFailed = 3,
}

impl PushRejection {
    /// Map a C callback `status`. `0` is a delivered frame (`None`); an
    /// unknown non-zero status is reported as a copy failure rather than
    /// dropped silently.
    pub fn from_status(status: i32) -> Option<Self> {
        match status {
            0 => None,
            1 => Some(Self::UnsupportedPixelFormat),
            2 => Some(Self::UnresolvableMultisample),
            _ => Some(Self::CopyFailed),
        }
    }

    /// Stable `code` set on the JS `Error` passed to `onError`.
    pub fn code(self) -> &'static str {
        match self {
            Self::UnsupportedPixelFormat => "UNSUPPORTED_PIXEL_FORMAT",
            Self::UnresolvableMultisample => "UNRESOLVABLE_MULTISAMPLE",
            Self::CopyFailed => "COPY_FAILED",
        }
    }

    /// Message of the JS `Error` passed to `onError`.
    pub fn message(self) -> &'static str {
        match self {
            Self::UnsupportedPixelFormat => {
                "onSharedTexture: dropping frames: the sender's pixel format cannot be imported by Electron"
            }
            Self::UnresolvableMultisample => {
                "onSharedTexture: dropping frames: the sender's multisampled texture is in a format that cannot be resolved"
            }
            Self::CopyFailed => {
                "onSharedTexture: dropping frames: staging the sender's texture failed on the GPU"
            }
        }
    }
}

/// What a native push callback carries: a frame to deliver, or the reason a
/// frame was dropped.
pub enum PushEvent<I> {
    Frame(I),
    Rejected(PushRejection),
}

/// Reports a rejection only when it differs from the last one reported since
/// the last delivered frame: the first rejected frame, a change of reason,
/// and the first rejection after frames flowed again. Every other rejected
/// frame is silent. Lock-free, so the push thread never blocks on it.
pub struct RejectionGate {
    /// 0 while frames are delivered, else the last reported `PushRejection`.
    last: std::sync::atomic::AtomicU8,
}

impl RejectionGate {
    pub fn new() -> Self {
        Self {
            last: std::sync::atomic::AtomicU8::new(0),
        }
    }

    /// Record a rejected frame; true when it must be reported.
    pub fn should_report(&self, rejection: PushRejection) -> bool {
        let code = rejection as u8;
        self.last.swap(code, std::sync::atomic::Ordering::AcqRel) != code
    }

    /// Record a delivered frame: the next rejection is reported again.
    pub fn delivered(&self) {
        self.last.store(0, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_zero_is_a_frame_and_known_statuses_map_to_their_reason() {
        assert_eq!(PushRejection::from_status(0), None);
        assert_eq!(
            PushRejection::from_status(1),
            Some(PushRejection::UnsupportedPixelFormat)
        );
        assert_eq!(
            PushRejection::from_status(2),
            Some(PushRejection::UnresolvableMultisample)
        );
        assert_eq!(
            PushRejection::from_status(3),
            Some(PushRejection::CopyFailed)
        );
    }

    #[test]
    fn an_unknown_status_is_a_copy_failure_not_a_frame() {
        assert_eq!(
            PushRejection::from_status(-7),
            Some(PushRejection::CopyFailed)
        );
        assert_eq!(
            PushRejection::from_status(42),
            Some(PushRejection::CopyFailed)
        );
    }

    #[test]
    fn every_reason_has_a_distinct_code_and_a_message_naming_the_api() {
        let all = [
            PushRejection::UnsupportedPixelFormat,
            PushRejection::UnresolvableMultisample,
            PushRejection::CopyFailed,
        ];
        let codes: std::collections::HashSet<_> = all.iter().map(|r| r.code()).collect();
        assert_eq!(codes.len(), all.len());
        for r in all {
            assert!(r.message().starts_with("onSharedTexture: "), "{r:?}");
        }
    }

    #[test]
    fn the_first_rejection_is_reported_and_repeats_are_not() {
        let gate = RejectionGate::new();
        assert!(gate.should_report(PushRejection::CopyFailed));
        assert!(!gate.should_report(PushRejection::CopyFailed));
        assert!(!gate.should_report(PushRejection::CopyFailed));
    }

    #[test]
    fn a_change_of_reason_is_reported() {
        let gate = RejectionGate::new();
        assert!(gate.should_report(PushRejection::UnresolvableMultisample));
        assert!(gate.should_report(PushRejection::UnsupportedPixelFormat));
        assert!(!gate.should_report(PushRejection::UnsupportedPixelFormat));
    }

    #[test]
    fn a_delivered_frame_rearms_the_same_reason() {
        let gate = RejectionGate::new();
        assert!(gate.should_report(PushRejection::CopyFailed));
        gate.delivered();
        assert!(gate.should_report(PushRejection::CopyFailed));
    }

    #[test]
    fn delivered_frames_alone_report_nothing() {
        let gate = RejectionGate::new();
        gate.delivered();
        gate.delivered();
        assert!(gate.should_report(PushRejection::CopyFailed));
    }
}
