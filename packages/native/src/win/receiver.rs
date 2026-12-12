use super::ffi;
use crate::push_rejection::{PushEvent, PushRejection};
use crate::receiver_slot::ReceiverSlot;
use std::ffi::CString;

/// Push-path frame sink. Invoked on the receiver's native push worker thread;
/// a `PushEvent::Frame`'s `SharedTextureHandleInfo` carries an NT HANDLE the
/// sink now owns, a `PushEvent::Rejected` reports a frame the worker dropped.
pub type FrameCallback = Box<dyn Fn(PushEvent<SharedTextureHandleInfo>) + Send + Sync>;

pub struct Receiver {
    /// The native handle and the push callback (see [`ReceiverSlot`]).
    slot: ReceiverSlot<ffi::SpoutReceiverHandle, FrameCallback>,
    buffer: Vec<u8>,
    #[allow(dead_code)]
    sender_name: String,
}

/// `extern "C"` trampoline handed to `spout_receiver_set_frame_callback`.
/// `ctx` is the `*const FrameCallback` owned by `Receiver::slot`.
unsafe extern "C" fn frame_callback_trampoline(
    ctx: *mut std::ffi::c_void,
    nt_handle: *mut std::ffi::c_void,
    width: u32,
    height: u32,
    dxgi_format: u32,
    status: i32,
) {
    let event = match PushRejection::from_status(status) {
        Some(rejection) => PushEvent::Rejected(rejection),
        None => PushEvent::Frame(SharedTextureHandleInfo {
            nt_handle: nt_handle as u64,
            width,
            height,
            format: dxgi_format,
        }),
    };
    let callback = unsafe { &*(ctx as *const FrameCallback) };
    // Never unwind across the FFI boundary. A panicking sink may already have
    // passed the handle on, so leaking it is the safe choice over a possible
    // double CloseHandle.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(event)));
}

/// Metadata + raw NT handle for a Spout frame received as a shared GPU texture.
///
/// `nt_handle` is a freshly minted kernel handle. Ownership is transferred to
/// the caller, who must close it exactly once (via `close_shared_handle`) —
/// also after passing it to Electron's `sharedTexture.importSharedTexture`,
/// which `DuplicateHandle`s its own copy instead of adopting this one.
pub struct SharedTextureHandleInfo {
    pub nt_handle: u64,
    pub width: u32,
    pub height: u32,
    /// Raw `DXGI_FORMAT` value. 87 = `B8G8R8A8_UNORM` (BGRA), which is what
    /// Spout senders default to.
    pub format: u32,
}

/// Decode a return value of `spout_receiver_receive_rgba` into a Rust-shaped
/// `Result`, copying the frame out of `buffer` on success. A free function so
/// the code table is unit tested without a Spout sender (#327).
///
/// Return codes:
/// - `0`  — frame received into `buffer` (`width x height`, RGBA)
/// - `1`  — no new frame (poll again)
/// - `2`  — dimensions changed (the next poll uses the updated size)
/// - `-1` — not connected (sender disconnected or never appeared)
/// - `-2` — the sender's texture is not 4 bytes per pixel RGBA / BGRA
/// - `-3` — the sender's multisampled texture cannot be resolved
/// - `-4` — a GPU resource the copy needs could not be created
fn decode_rgba_return(
    ret: i32,
    buffer: &[u8],
    width: u32,
    height: u32,
) -> Result<Option<(Vec<u8>, u32, u32)>, String> {
    match ret {
        0 => {
            let actual_size = (width as usize) * (height as usize) * 4;
            Ok(Some((buffer[..actual_size].to_vec(), width, height)))
        }
        1 | 2 => Ok(None),
        -1 => Err(
            "Shared texture receiver is not connected (sender disconnected or never appeared)"
                .into(),
        ),
        -2 => Err(
            "Spout sender's texture format cannot be read back as RGBA (only 8-bit RGBA / BGRA formats are supported)"
                .into(),
        ),
        -3 => Err(
            "Spout sender's texture is multisampled in a format that cannot be resolved for RGBA readback"
                .into(),
        ),
        -4 => Err("Staging the Spout sender's texture for RGBA readback failed on the GPU".into()),
        _ => Ok(None),
    }
}

/// Decode a return value of `spout_receiver_receive_shared_texture` (#327).
///
/// Return codes mirror `receive_rgba`:
/// - `0`  — frame received (`nt_handle` populated; null is an error)
/// - `1`  — no new frame
/// - `2`  — dimensions changed, poll again
/// - `-1` — not connected (sender disconnected or never appeared)
/// - `-2` — GPU op failed
/// - `-3` — the sender's multisampled texture cannot be resolved
fn decode_shared_texture_return(
    ret: i32,
    nt_handle: u64,
    width: u32,
    height: u32,
    format: u32,
) -> Result<Option<SharedTextureHandleInfo>, String> {
    match ret {
        0 => {
            if nt_handle == 0 {
                return Err("Spout returned success but shared NT handle is null".into());
            }
            Ok(Some(SharedTextureHandleInfo {
                nt_handle,
                width,
                height,
                format,
            }))
        }
        1 | 2 => Ok(None),
        -1 => Err(
            "Shared texture receiver is not connected (sender disconnected or never appeared)"
                .into(),
        ),
        -2 => Err("Spout shared-texture GPU operation failed".into()),
        -3 => Err(
            "Spout sender's texture is multisampled in a format that cannot be resolved into a shared texture"
                .into(),
        ),
        _ => Ok(None),
    }
}

unsafe impl Send for Receiver {}

impl Receiver {
    pub fn new(sender_name: &str) -> Result<Self, String> {
        let c_name = CString::new(sender_name).map_err(|e| e.to_string())?;
        let handle = unsafe { ffi::spout_receiver_create(c_name.as_ptr()) };
        if handle.is_null() {
            return Err("Failed to create Spout receiver".into());
        }
        Ok(Self {
            slot: ReceiverSlot::live(handle),
            buffer: Vec::new(),
            sender_name: sender_name.to_string(),
        })
    }

    #[allow(dead_code)]
    pub fn sender_name(&self) -> &str {
        &self.sender_name
    }

    /// The native handle while live (tests only).
    #[cfg(test)]
    pub(super) fn native_handle(&self) -> Option<ffi::SpoutReceiverHandle> {
        self.slot.handle()
    }

    pub fn destroy(&mut self) {
        // Destroy signals the push worker and joins it before releasing
        // anything, so once it returns no trampoline call can be running
        // or start — only then is it safe to free the boxed callback.
        self.slot
            .destroy(|h| unsafe { ffi::spout_receiver_destroy(h) });
    }

    /// Subscribe (`Some`) or unsubscribe (`None`) the push path. The C side
    /// stops and joins any running push worker before starting a new one, so
    /// the previous callback is no longer running when this returns and can
    /// be dropped. No-op after `destroy`.
    pub fn set_frame_callback(&mut self, callback: Option<FrameCallback>) {
        self.slot.set_callback(callback, |h, next| match next {
            Some(callback) => unsafe {
                let ctx = callback as *const FrameCallback as *mut std::ffi::c_void;
                ffi::spout_receiver_set_frame_callback(h, Some(frame_callback_trampoline), ctx);
            },
            None => unsafe {
                ffi::spout_receiver_set_frame_callback(h, None, std::ptr::null_mut());
            },
        });
    }

    pub fn has_new_frame(&self) -> bool {
        match self.slot.handle() {
            Some(h) => unsafe { ffi::spout_receiver_has_new_frame(h) != 0 },
            None => false,
        }
    }

    pub fn receive_rgba(&mut self) -> Result<Option<(Vec<u8>, u32, u32)>, String> {
        let handle = match self.slot.handle() {
            Some(h) => h,
            None => return Ok(None),
        };

        let mut width: u32 = 0;
        let mut height: u32 = 0;

        // Ensure buffer matches current sender dimensions.
        // On first call (dimensions unknown), pass empty buffer — C++ handles nullptr.
        let cached_w = self.width() as usize;
        let cached_h = self.height() as usize;
        let required = cached_w * cached_h * 4;
        if self.buffer.len() != required {
            self.buffer.resize(required, 0);
        }

        let ret = unsafe {
            ffi::spout_receiver_receive_rgba(
                handle,
                self.buffer.as_mut_ptr(),
                self.buffer.len() as u32,
                &mut width,
                &mut height,
            )
        };

        decode_rgba_return(ret, &self.buffer, width, height)
    }

    /// Receive a frame as a GPU-shared NT-handle texture (zero CPU readback).
    ///
    /// Returns `Ok(Some(info))` on success. The caller owns `info.nt_handle`
    /// and must close it exactly once, whether or not it was passed to
    /// Electron's `importSharedTexture` (which duplicates its own copy), to
    /// avoid leaking a kernel handle.
    pub fn receive_shared_texture(&self) -> Result<Option<SharedTextureHandleInfo>, String> {
        let handle = match self.slot.handle() {
            Some(h) => h,
            None => return Ok(None),
        };

        let mut nt_handle: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut width: u32 = 0;
        let mut height: u32 = 0;
        let mut format: u32 = 0;

        let ret = unsafe {
            ffi::spout_receiver_receive_shared_texture(
                handle,
                &mut nt_handle,
                &mut width,
                &mut height,
                &mut format,
            )
        };

        decode_shared_texture_return(ret, nt_handle as u64, width, height, format)
    }

    pub fn is_connected(&self) -> bool {
        match self.slot.handle() {
            Some(h) => unsafe { ffi::spout_receiver_is_connected(h) != 0 },
            None => false,
        }
    }

    pub fn width(&self) -> u32 {
        match self.slot.handle() {
            Some(h) => unsafe { ffi::spout_receiver_get_width(h) },
            None => 0,
        }
    }

    pub fn height(&self) -> u32 {
        match self.slot.handle() {
            Some(h) => unsafe { ffi::spout_receiver_get_height(h) },
            None => 0,
        }
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.destroy();
    }
}

/// List available Spout senders.
pub fn list_senders_json() -> Result<String, String> {
    unsafe {
        let ptr = ffi::spout_discovery_list_senders();
        if ptr.is_null() {
            return Err("Failed to list Spout senders".into());
        }
        // Always free the C string, even if UTF-8 conversion fails
        let result = std::ffi::CStr::from_ptr(ptr)
            .to_str()
            .map(|s| s.to_string())
            .map_err(|e| e.to_string());
        ffi::spout_discovery_free_string(ptr);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- decode_rgba_return / decode_shared_texture_return: the code tables
    // of spout_receiver_receive_rgba and spout_receiver_receive_shared_texture
    // (#327). The negative codes need a sender that fails on the GPU, so they
    // are pinned here rather than end to end.

    #[test]
    fn decode_rgba_return_code_0_copies_the_frame_out_of_the_buffer() {
        let buffer: Vec<u8> = (0..200).collect();
        let (pixels, w, h) = decode_rgba_return(0, &buffer, 3, 2)
            .expect("ret=0 must not error")
            .expect("ret=0 must yield Some");
        assert_eq!((w, h), (3, 2));
        assert_eq!(pixels, buffer[..3 * 2 * 4].to_vec());
    }

    #[test]
    fn decode_rgba_return_codes_1_2_and_unknown_return_none() {
        for code in [1, 2, 99] {
            assert!(
                decode_rgba_return(code, &[0; 4], 1, 1).unwrap().is_none(),
                "ret={code}"
            );
        }
    }

    #[test]
    fn decode_rgba_return_negative_codes_name_their_failure() {
        let cases = [
            (-1, "not connected"),
            (-2, "cannot be read back as RGBA"),
            (-3, "cannot be resolved for RGBA readback"),
            (-4, "failed on the GPU"),
        ];
        for (code, needle) in cases {
            let err =
                decode_rgba_return(code, &[0; 4], 1, 1).expect_err("negative code must be Err");
            assert!(err.contains(needle), "ret={code}: {err}");
        }
    }

    #[test]
    fn decode_shared_texture_return_code_0_carries_the_handle_and_size() {
        let info = decode_shared_texture_return(0, 0x1234, 64, 32, 87)
            .expect("ret=0 must not error")
            .expect("ret=0 must yield Some");
        assert_eq!(
            (info.nt_handle, info.width, info.height, info.format),
            (0x1234, 64, 32, 87)
        );
    }

    #[test]
    fn decode_shared_texture_return_code_0_with_a_null_handle_is_an_error() {
        let err = decode_shared_texture_return(0, 0, 64, 32, 87)
            .err()
            .expect("null handle must be Err");
        assert!(err.contains("null"), "got: {err}");
    }

    #[test]
    fn decode_shared_texture_return_codes_1_2_and_unknown_return_none() {
        for code in [1, 2, 99] {
            assert!(
                decode_shared_texture_return(code, 0x1, 1, 1, 87)
                    .unwrap()
                    .is_none(),
                "ret={code}"
            );
        }
    }

    #[test]
    fn decode_shared_texture_return_negative_codes_name_their_failure() {
        let cases = [
            (-1, "not connected"),
            (-2, "GPU operation failed"),
            (-3, "cannot be resolved into a shared texture"),
        ];
        for (code, needle) in cases {
            let err = decode_shared_texture_return(code, 0x1, 1, 1, 87)
                .err()
                .expect("negative code must be Err");
            assert!(err.contains(needle), "ret={code}: {err}");
        }
    }

    // ---- spout_ring_pick_slot: pure slot picker for the push staging ring.
    // A slot is free when the last NT handle handed out for it no longer
    // refers to its texture (held == 0) and no staging copy is writing it
    // (gpu_busy == 0). Mirrors the macOS syphon_ring_pick_slot cases.

    fn pick_slot(held: &[u8], busy: &[u8]) -> i32 {
        assert_eq!(held.len(), busy.len());
        unsafe { ffi::spout_ring_pick_slot(held.as_ptr(), busy.as_ptr(), held.len() as u32) }
    }

    #[test]
    fn ring_pick_slot_returns_first_free_slot() {
        assert_eq!(pick_slot(&[1, 0, 0], &[0, 0, 0]), 1);
    }

    #[test]
    fn ring_pick_slot_skips_gpu_busy_slot() {
        assert_eq!(pick_slot(&[0, 0, 0], &[1, 0, 0]), 1);
    }

    #[test]
    fn ring_pick_slot_returns_minus_one_when_all_held() {
        assert_eq!(pick_slot(&[1, 1, 1], &[0, 0, 0]), -1);
    }

    #[test]
    fn ring_pick_slot_empty_ring() {
        assert_eq!(pick_slot(&[], &[]), -1);
    }
}
