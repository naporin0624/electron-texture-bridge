mod ffi;
pub mod receiver;
#[cfg(test)]
pub(crate) mod test_support;

use crate::types::{PreviewCallback, RawTextureHandle};
use std::ffi::CString;

pub struct Sender {
    handle: ffi::SyphonBridgeHandle,
    /// Boxed so its address (the C callback context) stays stable. Freed only
    /// after the C side guarantees the callback is no longer running: on
    /// replacement (the C setter swaps under the preview mutex) and after
    /// `syphon_bridge_destroy`, which `Drop` runs before freeing it.
    preview_callback: Option<Box<PreviewCallback>>,
}

/// `extern "C"` trampoline handed to `syphon_bridge_set_preview`. `ctx` is the
/// `*const PreviewCallback` owned by `Sender::preview_callback`.
unsafe extern "C" fn preview_callback_trampoline(
    ctx: *mut std::ffi::c_void,
    rgba: *const u8,
    width: u32,
    height: u32,
) {
    if ctx.is_null() || rgba.is_null() {
        return;
    }
    let len = (width as usize) * (height as usize) * 4;
    let bytes = unsafe { std::slice::from_raw_parts(rgba, len) };
    let callback = unsafe { &*(ctx as *const PreviewCallback) };
    // Never unwind across the FFI boundary.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        callback(bytes, width, height)
    }));
}

/// Decide which preview callback stays owned after `syphon_bridge_set_preview`
/// returned `ret`, and what `set_preview` reports. Generic so it can be unit
/// tested without a Metal device.
///
/// - `0`: the C setter swapped the callback under the mutex the completion
///   handler holds while invoking it, so the previous one is no longer
///   running and is freed; `next` is installed.
/// - `-2`: the preview pipeline failed to build; the tap was left disabled
///   and the old callback is detached too.
/// - anything else: refused before touching the shared state, so `current`
///   is still installed (and still owned here). Callers that want it gone
///   detach with `set_preview(0, 0, None)`.
fn apply_set_preview_return<T>(
    ret: i32,
    current: Option<T>,
    next: Option<T>,
) -> (Option<T>, Result<(), String>) {
    match ret {
        0 => (next, Ok(())),
        -2 => (
            None,
            Err("Failed to build the Metal preview pipeline".into()),
        ),
        _ => (current, Err("Invalid preview size".into())),
    }
}

unsafe impl Send for Sender {}

impl Sender {
    pub fn new(name: &str) -> Result<Self, String> {
        let c_name = CString::new(name).map_err(|e| e.to_string())?;
        let handle = unsafe { ffi::syphon_bridge_create(c_name.as_ptr()) };
        if handle.is_null() {
            return Err("Failed to create Syphon Metal server".into());
        }
        Ok(Self {
            handle,
            preview_callback: None,
        })
    }

    /// Enable (`Some`) or disable (`None`) the downscaled preview tap. The
    /// preview fits inside `max_width x max_height` (aspect preserved).
    pub fn set_preview(
        &mut self,
        max_width: u32,
        max_height: u32,
        callback: Option<PreviewCallback>,
    ) -> Result<(), String> {
        let next = callback.map(Box::new);
        let ret = match &next {
            Some(boxed) => unsafe {
                let ctx = &**boxed as *const PreviewCallback as *mut std::ffi::c_void;
                ffi::syphon_bridge_set_preview(
                    self.handle,
                    max_width,
                    max_height,
                    Some(preview_callback_trampoline),
                    ctx,
                )
            },
            None => unsafe {
                ffi::syphon_bridge_set_preview(self.handle, 0, 0, None, std::ptr::null_mut())
            },
        };
        let (installed, result) = apply_set_preview_return(ret, self.preview_callback.take(), next);
        self.preview_callback = installed;
        result
    }

    /// No-op: Metal completion handlers deliver every preview on their own.
    /// Always `false` (nothing for the caller to poll).
    pub fn poll_preview(&self) -> bool {
        false
    }

    #[cfg(test)]
    fn texture_cache_count(&self) -> u32 {
        unsafe { ffi::syphon_bridge_texture_cache_count(self.handle) }
    }

    /// texture_handle: IOSurfaceID (from Electron, passed as i64)
    pub fn send(
        &self,
        texture_handle: RawTextureHandle,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        let surface_id = texture_handle as u32;
        let ret = unsafe { ffi::syphon_bridge_send(self.handle, surface_id, width, height) };
        if ret != 0 {
            Err("Failed to send texture via Syphon".into())
        } else {
            Ok(())
        }
    }

    /// Send IOSurface via direct pointer (from Electron's shared texture handle)
    pub fn send_surface(&self, surface_ptr: u64, width: u32, height: u32) -> Result<(), String> {
        let surface = surface_ptr as ffi::IOSurfaceRef;
        let ret = unsafe { ffi::syphon_bridge_send_surface(self.handle, surface, width, height) };
        if ret != 0 {
            Err("Failed to send IOSurface via Syphon".into())
        } else {
            Ok(())
        }
    }

    /// Send raw RGBA buffer data (from VideoFrame.copyTo())
    pub fn send_rgba(
        &self,
        data: &[u8],
        width: u32,
        height: u32,
        bytes_per_row: u32,
    ) -> Result<(), String> {
        let ret = unsafe {
            ffi::syphon_bridge_send_rgba(self.handle, data.as_ptr(), width, height, bytes_per_row)
        };
        if ret != 0 {
            Err("Failed to send RGBA buffer via Syphon".into())
        } else {
            Ok(())
        }
    }
}

impl Sender {
    /// Release the sender: destroy the native handle, then free the preview
    /// sink box (see `Drop`). The same as dropping it; the name makes the
    /// teardown visible where it runs.
    pub fn destroy(self) {
        drop(self);
    }
}

impl Drop for Sender {
    /// Ordered teardown, written out instead of left to field drop order:
    /// 1. `syphon_bridge_destroy` waits for in-flight sends and clears the
    ///    preview callback under the preview mutex, so once it returns the
    ///    trampoline is not running and cannot start;
    /// 2. only then is the boxed callback freed.
    fn drop(&mut self) {
        unsafe {
            ffi::syphon_bridge_destroy(self.handle);
        }
        self.preview_callback = None;
    }
}

/// Release a raw `IOSurfaceRef` minted by the receiver — exactly once per
/// handle, whether or not it was passed to Electron's `importSharedTexture`
/// (which retains its own reference). Returns `Ok(())` on success, or an error
/// describing the failure (null pointer).
pub fn close_shared_iosurface(raw_ptr: u64) -> Result<(), String> {
    if raw_ptr == 0 {
        return Err("Cannot close null IOSurface pointer".into());
    }
    let ret = unsafe { ffi::native_close_shared_iosurface(raw_ptr as usize) };
    if ret != 0 {
        return Err("CFRelease failed for shared IOSurface".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::test_support::{bgra, convert_bgra_to_rgba, receiver_for, TestSurface};
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn fit(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
        let (mut w, mut h) = (0u32, 0u32);
        unsafe { ffi::syphon_preview_fit_size(src_w, src_h, max_w, max_h, &mut w, &mut h) };
        (w, h)
    }

    #[test]
    fn preview_fit_size_keeps_aspect_and_never_upscales() {
        assert_eq!(fit(1920, 1080, 384, 216), (384, 216));
        assert_eq!(fit(1920, 1080, 384, 384), (384, 216)); // width-bound
        assert_eq!(fit(1080, 1920, 384, 216), (122, 216)); // portrait, height-bound
        assert_eq!(fit(320, 180, 384, 216), (320, 180)); // never upscaled
        assert_eq!(fit(4000, 1, 100, 100), (100, 1)); // never below 1
        assert_eq!(fit(0, 1080, 384, 216), (0, 0));
        assert_eq!(fit(1920, 1080, 0, 216), (0, 0));
    }

    #[test]
    fn preview_taps_cover_the_source_footprint() {
        assert_eq!(unsafe { ffi::syphon_preview_taps(1920, 384) }, 3); // 5x
        assert_eq!(unsafe { ffi::syphon_preview_taps(1920, 960) }, 1); // 2x
        assert_eq!(unsafe { ffi::syphon_preview_taps(384, 384) }, 1);
        assert_eq!(unsafe { ffi::syphon_preview_taps(100, 400) }, 1); // upscale
        assert_eq!(unsafe { ffi::syphon_preview_taps(7680, 100) }, 8); // clamped
        assert_eq!(unsafe { ffi::syphon_preview_taps(0, 0) }, 1);
    }

    type PreviewMsg = (Vec<u8>, u32, u32);

    fn preview_channel() -> (PreviewCallback, mpsc::Receiver<PreviewMsg>) {
        let (tx, rx) = mpsc::channel::<PreviewMsg>();
        let tx = std::sync::Mutex::new(tx);
        let cb: PreviewCallback = Box::new(move |bytes: &[u8], w: u32, h: u32| {
            let _ = tx.lock().unwrap().send((bytes.to_vec(), w, h));
        });
        (cb, rx)
    }

    fn pixel(frame: &PreviewMsg, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * frame.1 + x) * 4) as usize;
        [frame.0[i], frame.0[i + 1], frame.0[i + 2], frame.0[i + 3]]
    }

    // The one test that pins orientation + channel order without Electron:
    // a paint-like BGRA IOSurface (row 0 = top) with a red top half and a blue
    // bottom half must come back as upright RGBA bytes.
    #[test]
    fn preview_delivers_upright_rgba_bytes_fitted_to_the_bounds() {
        let mut sender = Sender::new("etb-preview-orientation-test").expect("create sender");
        let (cb, rx) = preview_channel();
        sender
            .set_preview(160, 160, Some(cb))
            .expect("enable preview");

        let surface = TestSurface::split(640, 360, bgra(255, 0, 0, 255), bgra(0, 0, 255, 255));
        sender.send_surface(surface.addr(), 640, 360).expect("send");

        let frame = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("preview frame");
        assert_eq!((frame.1, frame.2), (160, 90));
        assert_eq!(frame.0.len(), 160 * 90 * 4);
        assert_eq!(
            pixel(&frame, 80, 5),
            [255, 0, 0, 255],
            "top row must be red"
        );
        assert_eq!(
            pixel(&frame, 80, 84),
            [0, 0, 255, 255],
            "bottom row must be blue"
        );
        assert_eq!(pixel(&frame, 0, 0), [255, 0, 0, 255]);
        assert_eq!(pixel(&frame, 159, 89), [0, 0, 255, 255]);
    }

    #[test]
    fn preview_follows_a_source_resize() {
        let mut sender = Sender::new("etb-preview-resize-test").expect("create sender");
        let (cb, rx) = preview_channel();
        sender
            .set_preview(384, 216, Some(cb))
            .expect("enable preview");

        let landscape = TestSurface::split(1920, 1080, bgra(0, 255, 0, 255), bgra(0, 255, 0, 255));
        sender
            .send_surface(landscape.addr(), 1920, 1080)
            .expect("send");
        let first = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("first preview");
        assert_eq!((first.1, first.2), (384, 216));
        assert_eq!(pixel(&first, 10, 10), [0, 255, 0, 255]);

        let portrait = TestSurface::split(1080, 1920, bgra(255, 255, 255, 255), bgra(0, 0, 0, 255));
        sender
            .send_surface(portrait.addr(), 1080, 1920)
            .expect("send");
        let second = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("second preview");
        assert_eq!((second.1, second.2), (122, 216));
        assert_eq!(pixel(&second, 60, 2), [255, 255, 255, 255]);
        assert_eq!(pixel(&second, 60, 213), [0, 0, 0, 255]);
    }

    #[test]
    fn disabled_preview_never_calls_back() {
        let mut sender = Sender::new("etb-preview-disable-test").expect("create sender");
        let (cb, rx) = preview_channel();
        sender
            .set_preview(64, 64, Some(cb))
            .expect("enable preview");
        sender.set_preview(0, 0, None).expect("disable preview");

        let surface = TestSurface::split(128, 128, bgra(1, 2, 3, 255), bgra(1, 2, 3, 255));
        for _ in 0..5 {
            sender.send_surface(surface.addr(), 128, 128).expect("send");
        }
        drop(sender); // drains every in-flight publish
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
    }

    #[test]
    fn preview_rejects_a_zero_bound() {
        let mut sender = Sender::new("etb-preview-zero-test").expect("create sender");
        let (cb, _rx) = preview_channel();
        assert!(sender.set_preview(0, 216, Some(cb)).is_err());
    }

    // Dropping the sender (destroy) while preview deliveries are in flight
    // must not call into the freed callback (a crash would fail the binary).
    #[test]
    fn sender_drop_with_preview_in_flight_does_not_crash() {
        let surface = TestSurface::split(1280, 720, bgra(9, 9, 9, 255), bgra(9, 9, 9, 255));
        for i in 0..100 {
            let mut sender =
                Sender::new(&format!("etb-preview-drop-test-{i}")).expect("create sender");
            let (cb, _rx) = preview_channel();
            sender
                .set_preview(320, 180, Some(cb))
                .expect("enable preview");
            for _ in 0..3 {
                sender
                    .send_surface(surface.addr(), 1280, 720)
                    .expect("send");
            }
            drop(sender);
        }
    }

    // Swapping the callback while publishes are in flight: once set_preview(b)
    // returns, `a` (freed right then) is never called again; the frames still
    // in flight go to `b` (deliver_preview reads the current callback), and
    // dropping the sender drains the rest without calling into a freed box.
    #[test]
    fn preview_callback_swap_with_publishes_in_flight() {
        let surface = TestSurface::split(1280, 720, bgra(7, 7, 7, 255), bgra(7, 7, 7, 255));
        let mut b_frames = 0usize;
        for i in 0..100 {
            let mut sender =
                Sender::new(&format!("etb-preview-swap-test-{i}")).expect("create sender");
            let (cb_a, rx_a) = preview_channel();
            let (cb_b, rx_b) = preview_channel();
            sender
                .set_preview(320, 180, Some(cb_a))
                .expect("enable preview a");
            for _ in 0..3 {
                sender
                    .send_surface(surface.addr(), 1280, 720)
                    .expect("send");
            }
            sender
                .set_preview(320, 180, Some(cb_b))
                .expect("swap to preview b");
            // Everything `a` will ever get has arrived by now.
            let a_before = rx_a.try_iter().count();
            for _ in 0..3 {
                sender
                    .send_surface(surface.addr(), 1280, 720)
                    .expect("send");
            }
            drop(sender); // drains every in-flight publish
            assert_eq!(
                rx_a.try_iter().count(),
                0,
                "callback a was invoked after it was replaced (had {a_before} before)"
            );
            b_frames += rx_b.try_iter().count();
        }
        assert!(b_frames > 0, "the replacement callback must receive frames");
    }

    // lib.rs's failure path: a refused replacement leaves the old callback
    // installed, and the follow-up detach must silence it.
    #[test]
    fn refused_replacement_then_detach_silences_the_old_callback() {
        let mut sender = Sender::new("etb-preview-refused-test").expect("create sender");
        let (cb_a, rx_a) = preview_channel();
        let (cb_b, _rx_b) = preview_channel();
        sender
            .set_preview(64, 64, Some(cb_a))
            .expect("enable preview a");
        assert!(sender.set_preview(0, 64, Some(cb_b)).is_err());
        sender.set_preview(0, 0, None).expect("detach");

        let surface = TestSurface::split(128, 128, bgra(1, 2, 3, 255), bgra(1, 2, 3, 255));
        for _ in 0..3 {
            sender.send_surface(surface.addr(), 128, 128).expect("send");
        }
        drop(sender);
        assert!(rx_a.try_recv().is_err());
    }

    #[test]
    fn poll_preview_is_a_no_op_on_macos() {
        let mut sender = Sender::new("etb-preview-poll-test").expect("create sender");
        assert!(!sender.poll_preview());
        let (cb, _rx) = preview_channel();
        sender
            .set_preview(64, 64, Some(cb))
            .expect("enable preview");
        let surface = TestSurface::split(128, 128, bgra(1, 2, 3, 255), bgra(1, 2, 3, 255));
        sender.send_surface(surface.addr(), 128, 128).expect("send");
        assert!(!sender.poll_preview());
    }

    #[test]
    fn texture_cache_reuses_wrappers_per_surface_and_drops_them_on_resize() {
        let sender = Sender::new("etb-texture-cache-test").expect("create sender");
        let a = TestSurface::split(256, 128, bgra(1, 1, 1, 255), bgra(1, 1, 1, 255));
        let b = TestSurface::split(256, 128, bgra(2, 2, 2, 255), bgra(2, 2, 2, 255));

        for _ in 0..5 {
            sender.send_surface(a.addr(), 256, 128).expect("send a");
        }
        assert_eq!(
            sender.texture_cache_count(),
            1,
            "same surface reuses one wrapper"
        );

        sender.send_surface(b.addr(), 256, 128).expect("send b");
        sender
            .send_surface(a.addr(), 256, 128)
            .expect("send a again");
        assert_eq!(sender.texture_cache_count(), 2);

        let resized = TestSurface::split(512, 256, bgra(3, 3, 3, 255), bgra(3, 3, 3, 255));
        sender
            .send_surface(resized.addr(), 512, 256)
            .expect("send resized");
        assert_eq!(
            sender.texture_cache_count(),
            1,
            "a resize retires the old pool"
        );
    }

    // A capturer pool that is abandoned (renderer reload / crash) must not
    // stay retained by the cache until the next resize.
    #[test]
    fn texture_cache_drops_wrappers_of_an_abandoned_pool() {
        let sender = Sender::new("etb-texture-cache-idle-test").expect("create sender");
        let make_pool = |seed: u32| -> Vec<TestSurface> {
            (0..8)
                .map(|i| TestSurface::split(64, 64, bgra(seed, i, 0, 255), bgra(seed, i, 0, 255)))
                .collect()
        };
        let old_pool = make_pool(1);
        for s in &old_pool {
            sender.send_surface(s.addr(), 64, 64).expect("send old");
        }
        assert_eq!(sender.texture_cache_count(), 8);

        let new_pool = make_pool(2);
        for _ in 0..20 {
            for s in &new_pool {
                sender.send_surface(s.addr(), 64, 64).expect("send new");
            }
        }
        assert_eq!(
            sender.texture_cache_count(),
            8,
            "only the live pool stays cached"
        );
    }

    #[test]
    fn texture_cache_is_bounded() {
        let sender = Sender::new("etb-texture-cache-bound-test").expect("create sender");
        let surfaces: Vec<TestSurface> = (0..24)
            .map(|i| TestSurface::split(64, 64, bgra(i, i, i, 255), bgra(i, i, i, 255)))
            .collect();
        for s in &surfaces {
            sender.send_surface(s.addr(), 64, 64).expect("send");
        }
        assert_eq!(sender.texture_cache_count(), 16);
    }

    /// Fill a `width x height` frame whose left half is `left` and right half
    /// is `right`, each given as the 4 bytes of one pixel.
    fn split_frame(width: u32, height: u32, left: [u8; 4], right: [u8; 4]) -> Vec<u8> {
        (0..height)
            .flat_map(|_| (0..width).map(move |x| if x < width / 2 { left } else { right }))
            .flatten()
            .collect()
    }

    fn rgba_at(frame: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * width + x) * 4) as usize;
        [frame[i], frame[i + 1], frame[i + 2], frame[i + 3]]
    }

    // `receiveFrame()` is documented as tightly packed RGBA. A frame sent
    // through Syphon in-process must come back with R, G and B in place, and
    // with left and right not swapped. Rows are not checked: every row is the
    // same, and `syphon_receiver_receive_rgba` always flips rows.
    #[test]
    fn receive_rgba_returns_rgba_byte_order() {
        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        // `syphon_bridge_send_rgba` copies the bytes as they are into a
        // `kCVPixelFormatType_32BGRA` IOSurface (`MTLPixelFormatBGRA8Unorm`),
        // so despite its name it expects B, G, R, A. Logical colours:
        // left  R=200 G=100 B=50  A=255
        // right R=10  G=150 B=240 A=255
        let left_bgra = [50, 100, 200, 255];
        let right_bgra = [240, 150, 10, 255];
        let frame = split_frame(WIDTH, HEIGHT, left_bgra, right_bgra);

        let name = "etb-receive-rgba-order-test";
        let sender = Sender::new(name).expect("create Syphon sender");

        let receiver = receiver_for(&sender);

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let (pixels, width, height) = loop {
            sender
                .send_rgba(&frame, WIDTH, HEIGHT, WIDTH * 4)
                .expect("send frame");
            match receiver.receive_rgba().expect("receive_rgba") {
                Some(received) => break received,
                None if std::time::Instant::now() >= deadline => {
                    panic!("no frame received from {name} within 5 s")
                }
                None => std::thread::sleep(Duration::from_millis(20)),
            }
        };

        assert_eq!((width, height), (WIDTH, HEIGHT));
        assert_eq!(pixels.len(), (WIDTH * HEIGHT * 4) as usize);
        let y = HEIGHT / 2;
        assert_eq!(
            rgba_at(&pixels, width, 8, y),
            [200, 100, 50, 255],
            "left half must be RGBA"
        );
        assert_eq!(
            rgba_at(&pixels, width, WIDTH - 8, y),
            [10, 150, 240, 255],
            "right half must be RGBA"
        );
    }

    /// A callback that only holds `token`, so `Arc::strong_count` shows
    /// whether the receiver still owns it.
    fn counting_callback(token: &std::sync::Arc<()>) -> receiver::FrameCallback {
        let token = std::sync::Arc::clone(token);
        Box::new(move |_| {
            let _ = &token;
        })
    }

    #[test]
    fn dropping_a_receiver_destroys_the_native_receiver() {
        // #322: `Drop for Receiver` must release the native receiver, not just
        // the boxed callback the slot frees on its own.
        let sender = Sender::new("etb-receiver-drop-test").expect("create Syphon sender");
        let receiver = receiver_for(&sender);
        let handle = receiver.native_handle().expect("live receiver handle");
        let id = unsafe { ffi::syphon_debug_receiver_id(handle) };
        assert_ne!(id, 0);
        assert_eq!(unsafe { ffi::syphon_debug_receiver_id_is_live(id) }, 1);

        drop(receiver);

        assert_eq!(
            unsafe { ffi::syphon_debug_receiver_id_is_live(id) },
            0,
            "drop destroys the native receiver"
        );
    }

    #[test]
    fn destroy_unregisters_the_native_receiver_once() {
        let sender = Sender::new("etb-receiver-destroy-test").expect("create Syphon sender");
        let mut receiver = receiver_for(&sender);
        let id = unsafe { ffi::syphon_debug_receiver_id(receiver.native_handle().expect("live")) };

        receiver.destroy();
        assert_eq!(unsafe { ffi::syphon_debug_receiver_id_is_live(id) }, 0);
        receiver.destroy(); // no-op, no double destroy
        assert_eq!(
            unsafe { ffi::syphon_debug_receiver_id(std::ptr::null_mut()) },
            0
        );
    }

    #[test]
    fn receiver_frees_its_callback_on_replace_and_destroy() {
        let sender = Sender::new("etb-receiver-slot-test").expect("create Syphon sender");
        let mut receiver = receiver_for(&sender);
        let first = std::sync::Arc::new(());
        let second = std::sync::Arc::new(());

        receiver.set_frame_callback(Some(counting_callback(&first)));
        assert_eq!(std::sync::Arc::strong_count(&first), 2);

        receiver.set_frame_callback(Some(counting_callback(&second)));
        assert_eq!(
            std::sync::Arc::strong_count(&first),
            1,
            "replaced callback freed"
        );
        assert_eq!(std::sync::Arc::strong_count(&second), 2);

        receiver.destroy();
        assert_eq!(
            std::sync::Arc::strong_count(&second),
            1,
            "destroy frees the callback"
        );
        assert!(!receiver.is_valid());
        assert_eq!((receiver.width(), receiver.height()), (0, 0));

        receiver.destroy();
        let late = std::sync::Arc::new(());
        receiver.set_frame_callback(Some(counting_callback(&late)));
        assert_eq!(
            std::sync::Arc::strong_count(&late),
            1,
            "no-op after destroy"
        );
    }

    #[test]
    fn convert_bgra_to_rgba_swaps_red_and_blue() {
        let src = [50, 100, 200, 255, 240, 150, 10, 128];
        let mut dst = [0u8; 8];
        convert_bgra_to_rgba(&src, &mut dst);
        assert_eq!(dst, [200, 100, 50, 255, 10, 150, 240, 128]);
    }

    #[test]
    fn set_preview_return_0_installs_the_next_callback() {
        assert_eq!(
            apply_set_preview_return(0, Some(1), Some(2)),
            (Some(2), Ok(()))
        );
        assert_eq!(apply_set_preview_return(0, Some(1), None), (None, Ok(())));
    }

    #[test]
    fn set_preview_return_minus_2_detaches_every_callback() {
        let (installed, result) = apply_set_preview_return(-2, Some(1), Some(2));
        assert_eq!(installed, None);
        let err = result.expect_err("-2 must be Err");
        assert!(err.contains("pipeline"), "got: {err}");
    }

    #[test]
    fn set_preview_refusal_keeps_the_current_callback() {
        let (installed, result) = apply_set_preview_return(-1, Some(1), Some(2));
        assert_eq!(installed, Some(1));
        let err = result.expect_err("-1 must be Err");
        assert!(err.contains("Invalid preview size"), "got: {err}");
    }

    // ---- #242: Sender::send and close_shared_iosurface error checks ----

    #[link(name = "IOSurface", kind = "framework")]
    extern "C" {
        fn IOSurfaceGetID(buffer: ffi::IOSurfaceRef) -> u32;
        fn IOSurfaceLock(buffer: ffi::IOSurfaceRef, options: u32, seed: *mut u32) -> i32;
        fn IOSurfaceUnlock(buffer: ffi::IOSurfaceRef, options: u32, seed: *mut u32) -> i32;
        fn IOSurfaceGetBaseAddress(buffer: ffi::IOSurfaceRef) -> *const u8;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRetain(cf: *const std::ffi::c_void) -> *const std::ffi::c_void;
    }

    #[test]
    fn send_publishes_a_surface_looked_up_by_id() {
        let sender = Sender::new("etb-send-by-id-test").expect("create sender");
        let surface = TestSurface::split(64, 64, bgra(1, 2, 3, 255), bgra(1, 2, 3, 255));
        let id = unsafe { IOSurfaceGetID(surface.addr() as ffi::IOSurfaceRef) };
        assert!(sender.send(i64::from(id), 64, 64).is_ok());
    }

    #[test]
    fn send_rejects_an_unknown_surface_id() {
        let sender = Sender::new("etb-send-unknown-id-test").expect("create sender");
        let err = sender
            .send(i64::from(u32::MAX), 64, 64)
            .expect_err("an IOSurface ID that does not exist must be refused");
        assert!(err.contains("Syphon"), "got: {err}");
    }

    #[test]
    fn close_shared_iosurface_rejects_null() {
        let err = close_shared_iosurface(0).expect_err("null must be refused");
        assert!(err.contains("null"), "got: {err}");
    }

    #[test]
    fn close_shared_iosurface_releases_one_retain() {
        let surface = TestSurface::split(8, 8, bgra(1, 1, 1, 255), bgra(1, 1, 1, 255));
        // The extra retain stands in for the one the receiver hands out; the
        // TestSurface drop releases the original.
        unsafe { CFRetain(surface.addr() as *const std::ffi::c_void) };
        assert_eq!(close_shared_iosurface(surface.addr()), Ok(()));
    }

    // ---- #241: Receiver getters, receive_rgba buffer sizing, flipY, teardown ----

    const DEADLINE: Duration = Duration::from_secs(5);

    /// Publish `frame` until the receiver reports a new frame.
    fn send_until_new_frame(
        sender: &Sender,
        receiver: &receiver::Receiver,
        frame: &[u8],
        width: u32,
        height: u32,
    ) {
        let deadline = std::time::Instant::now() + DEADLINE;
        while !receiver.has_new_frame() {
            assert!(
                std::time::Instant::now() < deadline,
                "no new frame within {DEADLINE:?}"
            );
            sender
                .send_rgba(frame, width, height, width * 4)
                .expect("send frame");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn receiver_reports_a_new_frame_and_its_size() {
        let sender = Sender::new("etb-receiver-getters-test").expect("create sender");
        let receiver = receiver_for(&sender);
        assert!(receiver.is_valid(), "connected to a live server");
        assert!(!receiver.has_new_frame(), "nothing published yet");
        assert_eq!((receiver.width(), receiver.height()), (0, 0));

        let frame = vec![0x40u8; 48 * 24 * 4];
        send_until_new_frame(&sender, &receiver, &frame, 48, 24);
        let (_, w, h) = receiver
            .receive_rgba()
            .expect("receive_rgba")
            .expect("a frame is waiting");
        assert_eq!((w, h), (48, 24));
        assert_eq!((receiver.width(), receiver.height()), (48, 24));
    }

    // With no cached size the first read allocates 1920x1080x4 bytes, so a
    // 720p frame fits on the very first call.
    #[test]
    fn receive_rgba_reads_a_frame_up_to_1080p_on_the_first_call() {
        const W: u32 = 1280;
        const H: u32 = 720;
        let sender = Sender::new("etb-receive-rgba-first-call-test").expect("create sender");
        let receiver = receiver_for(&sender);
        let frame = vec![0x11u8; (W * H * 4) as usize];
        send_until_new_frame(&sender, &receiver, &frame, W, H);
        let (pixels, w, h) = receiver
            .receive_rgba()
            .expect("receive_rgba")
            .expect("a 720p frame fits the default buffer");
        assert_eq!((w, h), (W, H));
        assert_eq!(pixels.len(), (W * H * 4) as usize);
    }

    // A frame larger than 1080p does not fit the first buffer: that call
    // returns None and caches the size, and the next one allocates
    // width x height x 4 and reads it.
    #[test]
    fn receive_rgba_grows_the_buffer_to_the_cached_size() {
        const W: u32 = 2560;
        const H: u32 = 1440;
        let sender = Sender::new("etb-receive-rgba-grow-test").expect("create sender");
        let receiver = receiver_for(&sender);
        let frame = vec![0x22u8; (W * H * 4) as usize];
        send_until_new_frame(&sender, &receiver, &frame, W, H);
        assert!(
            receiver.receive_rgba().expect("receive_rgba").is_none(),
            "a 1440p frame does not fit the default buffer"
        );
        assert_eq!((receiver.width(), receiver.height()), (W, H));
        let (pixels, w, h) = receiver
            .receive_rgba()
            .expect("receive_rgba")
            .expect("the second call allocates the cached size");
        assert_eq!((w, h), (W, H));
        assert_eq!(pixels.len(), (W * H * 4) as usize);
    }

    /// Receive one shared IOSurface frame of `surface`, read its top-left
    /// pixel and release it.
    fn shared_top_left(
        sender: &Sender,
        receiver: &receiver::Receiver,
        surface: &TestSurface,
    ) -> [u8; 4] {
        let deadline = std::time::Instant::now() + DEADLINE;
        let info = loop {
            sender.send_surface(surface.addr(), 64, 64).expect("send");
            if let Some(info) = receiver
                .receive_shared_iosurface()
                .expect("receive_shared_iosurface")
            {
                break info;
            }
            assert!(std::time::Instant::now() < deadline, "no shared frame");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!((info.width, info.height), (64, 64));
        let ptr = info.iosurface_ptr as ffi::IOSurfaceRef;
        let pixel = unsafe {
            IOSurfaceLock(ptr, 1, std::ptr::null_mut());
            let base = IOSurfaceGetBaseAddress(ptr);
            let px = [*base, *base.add(1), *base.add(2), *base.add(3)];
            IOSurfaceUnlock(ptr, 1, std::ptr::null_mut());
            px
        };
        close_shared_iosurface(info.iosurface_ptr).expect("release");
        pixel
    }

    #[test]
    fn set_flip_y_changes_the_shared_surface_orientation() {
        let sender = Sender::new("etb-receiver-flip-test").expect("create sender");
        let receiver = receiver_for(&sender);
        let surface = TestSurface::split(64, 64, bgra(255, 0, 0, 255), bgra(0, 0, 255, 255));

        receiver.set_flip_y(true);
        let flipped = shared_top_left(&sender, &receiver, &surface);
        receiver.set_flip_y(false);
        let straight = shared_top_left(&sender, &receiver, &surface);
        assert_ne!(
            flipped, straight,
            "flipY must swap which half lands in the first row"
        );
    }

    #[test]
    fn dropping_a_receiver_frees_its_callback() {
        let sender = Sender::new("etb-receiver-drop-test").expect("create sender");
        let mut receiver = receiver_for(&sender);
        let token = std::sync::Arc::new(());
        receiver.set_frame_callback(Some(counting_callback(&token)));
        assert_eq!(std::sync::Arc::strong_count(&token), 2);
        drop(receiver);
        assert_eq!(std::sync::Arc::strong_count(&token), 1, "drop frees it");
    }

    #[test]
    fn list_servers_json_returns_a_json_array() {
        let json = receiver::list_servers_json().expect("list servers");
        let value: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");
        assert!(value.is_array(), "got: {json}");
    }

    // Regression: `Sender::drop` used to call `-[SyphonMetalServer stop]` while
    // Syphon's own completed handler for a just-committed publish was still
    // running `-[SyphonServerConnectionManager publishNewFrame]` on a Metal
    // completion thread. Stopping released the connection manager's dispatch
    // queue under that `dispatch_sync`, crashing the process with SIGSEGV
    // (completion thread) or SIGTRAP "Premature release of a locked queue"
    // (stopping thread). A crash of the test binary is the failure signal.
    //
    // 720p rather than 4K on purpose: the small blit finishes on the GPU
    // within the few hundred microseconds between commit and drop, so
    // Syphon's handler is reliably mid-publish when `stop` runs (crashed
    // every run pre-fix; 4K at 300 iterations only crashed ~1 run in 5).
    #[test]
    fn sender_drop_right_after_publish_does_not_crash() {
        const WIDTH: u32 = 1280;
        const HEIGHT: u32 = 720;
        const ITERATIONS: usize = 500;
        const SENDS_PER_SENDER: usize = 3;

        let bytes_per_row = WIDTH * 4;
        let frame = vec![0x7fu8; (bytes_per_row * HEIGHT) as usize];

        for i in 0..ITERATIONS {
            let sender =
                Sender::new(&format!("etb-stop-race-test-{i}")).expect("create Syphon sender");
            for _ in 0..SENDS_PER_SENDER {
                sender
                    .send_rgba(&frame, WIDTH, HEIGHT, bytes_per_row)
                    .expect("publish RGBA frame");
            }
            drop(sender);
        }
    }
}
