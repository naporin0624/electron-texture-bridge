mod ffi;
pub mod receiver;
#[cfg(test)]
pub(crate) mod test_support;

use crate::types::{PreviewCallback, RawTextureHandle};
use std::ffi::CString;

pub struct Sender {
    handle: ffi::SpoutBridgeHandle,
    /// Boxed so its address (the C callback context) stays stable. The C side
    /// only invokes it synchronously inside `spout_bridge_send` /
    /// `spout_bridge_poll_preview` (both on this thread), so replacing
    /// or dropping it between calls (and after destroy in `Drop`) is safe.
    preview_callback: Option<Box<PreviewCallback>>,
}

/// `extern "C"` trampoline handed to `spout_bridge_set_preview`. `ctx` is the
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

// SpoutBridge の内部ポインタはスレッドをまたがないので unsafe impl
unsafe impl Send for Sender {}

impl Sender {
    pub fn new(name: &str, width: u32, height: u32) -> Result<Self, String> {
        let c_name = CString::new(name).map_err(|e| e.to_string())?;
        let handle = unsafe { ffi::spout_bridge_create(c_name.as_ptr(), width, height) };
        if handle.is_null() {
            return Err("Failed to create Spout sender (D3D11 init failed?)".into());
        }
        Ok(Self {
            handle,
            preview_callback: None,
        })
    }

    /// Enable (`Some`) or disable (`None`) the downscaled preview tap. The
    /// preview is the smallest power-of-two mip level of the frame covering
    /// the aspect-fitted `max_width x max_height` bounds.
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
                ffi::spout_bridge_set_preview(
                    self.handle,
                    max_width,
                    max_height,
                    Some(preview_callback_trampoline),
                    ctx,
                )
            },
            None => unsafe {
                ffi::spout_bridge_set_preview(self.handle, 0, 0, None, std::ptr::null_mut())
            },
        };
        if ret != 0 {
            // Refused before touching the bridge: the previous callback is
            // still installed (and still owned here). Callers that want it
            // gone detach with `set_preview(0, 0, None)`.
            return Err("Invalid preview size".into());
        }
        self.preview_callback = next;
        Ok(())
    }

    /// Deliver finished preview readbacks without sending. Returns whether a
    /// readback is still pending (poll again later).
    pub fn poll_preview(&self) -> bool {
        unsafe { ffi::spout_bridge_poll_preview(self.handle) == 1 }
    }

    pub fn send(&self, texture_handle: RawTextureHandle) -> Result<(), String> {
        let ret = unsafe { ffi::spout_bridge_send(self.handle, texture_handle) };
        if ret != 0 {
            Err("Failed to send texture via Spout".into())
        } else {
            Ok(())
        }
    }

    #[allow(dead_code)]
    pub fn resize(&self, width: u32, height: u32) -> Result<(), String> {
        let ret = unsafe { ffi::spout_bridge_resize(self.handle, width, height) };
        if ret != 0 {
            Err("Failed to resize Spout sender".into())
        } else {
            Ok(())
        }
    }

    /// Send raw RGBA buffer data (stub for Windows - not yet implemented)
    pub fn send_rgba(
        &self,
        _data: &[u8],
        _width: u32,
        _height: u32,
        _bytes_per_row: u32,
    ) -> Result<(), String> {
        Err("send_rgba is not yet implemented for Windows/Spout".into())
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
    /// 1. `spout_bridge_destroy` clears the preview callback first. The
    ///    callback only runs synchronously inside `send` / `poll_preview`, so
    ///    once it returns the trampoline is not running and cannot start;
    /// 2. only then is the boxed callback freed.
    fn drop(&mut self) {
        unsafe {
            ffi::spout_bridge_destroy(self.handle);
        }
        self.preview_callback = None;
    }
}

/// Close a raw NT HANDLE minted by the receiver — exactly once per handle,
/// whether or not it was passed to Electron's `importSharedTexture` (which
/// duplicates its own copy). Returns `Ok(())` on success, or an error
/// describing the failure (invalid handle, CloseHandle failure).
pub fn close_shared_handle(raw_handle: u64) -> Result<(), String> {
    if raw_handle == 0 {
        return Err("Cannot close null NT handle".into());
    }
    let ret = unsafe { ffi::native_close_shared_handle(raw_handle as usize) };
    if ret != 0 {
        return Err("CloseHandle failed for shared NT handle".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::test_support::{
        LegacySharedMipTexture, LegacySharedMsaaTexture, SharedSourceTexture,
    };
    use super::*;

    fn pick(src_w: u32, src_h: u32, max_w: u32, max_h: u32, levels: u32) -> (u32, u32, u32) {
        let (mut level, mut w, mut h) = (0u32, 0u32, 0u32);
        unsafe {
            ffi::spout_preview_pick_mip(
                src_w, src_h, max_w, max_h, levels, &mut level, &mut w, &mut h,
            )
        };
        (level, w, h)
    }

    fn fit(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
        let (mut w, mut h) = (0u32, 0u32);
        unsafe { ffi::spout_preview_fit_size(src_w, src_h, max_w, max_h, &mut w, &mut h) };
        (w, h)
    }

    #[test]
    fn preview_fit_size_keeps_aspect_and_never_upscales() {
        assert_eq!(fit(1920, 1080, 384, 216), (384, 216));
        assert_eq!(fit(1080, 1920, 384, 216), (122, 216));
        assert_eq!(fit(320, 180, 384, 216), (320, 180));
        assert_eq!(fit(0, 1080, 384, 216), (0, 0));
    }

    #[test]
    fn preview_pick_mip_chooses_the_smallest_level_covering_the_bounds() {
        // 1920x1080 has 11 levels: 960x540, 480x270, 240x135, ...
        assert_eq!(pick(1920, 1080, 384, 216, 11), (2, 480, 270));
        assert_eq!(pick(1920, 1080, 480, 270, 11), (2, 480, 270));
        assert_eq!(pick(1920, 1080, 960, 540, 11), (1, 960, 540));
        assert_eq!(pick(1920, 1080, 4000, 4000, 11), (0, 1920, 1080));
        // capped by the available mip levels
        assert_eq!(pick(1920, 1080, 16, 9, 2), (1, 960, 540));
        // degenerate bounds keep level 0
        assert_eq!(pick(1920, 1080, 0, 0, 11), (0, 1920, 1080));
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
    // through Spout in-process must come back with R, G and B in place, and
    // with left and right not swapped. Rows are not checked: every row is the
    // same.
    //
    // `Sender::send_rgba` is not implemented on Windows, so the frame goes in
    // the way Electron's paint texture does: a shared B8G8R8A8 texture passed
    // to `Sender::send` as an NT handle.
    #[test]
    fn receive_rgba_returns_rgba_byte_order() {
        use std::time::{Duration, Instant};

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        // The source texture is DXGI_FORMAT_B8G8R8A8_UNORM (what Electron's
        // compositor produces), and SpoutDX creates the sender in the source
        // texture's format, so the bytes are B, G, R, A. Logical colours:
        // left  R=200 G=100 B=50  A=255
        // right R=10  G=150 B=240 A=255
        let left_bgra = [50, 100, 200, 255];
        let right_bgra = [240, 150, 10, 255];
        let frame = split_frame(WIDTH, HEIGHT, left_bgra, right_bgra);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);

        let name = "etb-receive-rgba-order-test";
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        // Resend every poll so the result does not depend on whether Spout's
        // frame counter counts frames sent before the receiver first looked.
        // receive_rgba returns Ok(None) for "no new frame" and for "staging
        // (re)allocated", and Err while the sender is not yet in Spout's
        // sender map.
        let deadline = Instant::now() + Duration::from_secs(5);
        let (pixels, width, height) = loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            match receiver.receive_rgba() {
                Ok(Some(received)) => break received,
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => panic!("no frame received from {name} within 5 s"),
                Err(e) => panic!("Spout receiver never connected to {name}: {e}"),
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

    // `receive_rgba` copies 4 bytes per pixel per row. A sender whose texture
    // is narrower (here R8_UNORM, 1 byte per pixel) must make it fail instead
    // of reading past the mapped staging rows and returning garbage (#156).
    #[test]
    fn receive_rgba_rejects_a_sender_that_is_not_4_bytes_per_pixel() {
        use std::time::{Duration, Instant};
        use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_R8_UNORM;

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        let pixels = vec![0x7f; (WIDTH * HEIGHT) as usize];
        let source =
            SharedSourceTexture::with_format(&pixels, WIDTH, HEIGHT, DXGI_FORMAT_R8_UNORM, 1);

        let name = "etb-receive-rgba-format-test";
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        // Until the sender is in Spout's sender map the receiver errors with
        // "not connected"; wait for it to see the sender (width() is set from
        // the sender map), then the error must be the format one. It must
        // never hand back a frame.
        let deadline = Instant::now() + Duration::from_secs(5);
        let error = loop {
            sender
                .send(source.raw_handle())
                .expect("send R8 texture via Spout");
            let result = receiver.receive_rgba();
            if let Ok(Some((_, w, h))) = result {
                panic!("received a {w}x{h} frame from an R8_UNORM sender");
            }
            if let Err(e) = result {
                if receiver.width() == WIDTH {
                    break e;
                }
            }
            assert!(
                Instant::now() < deadline,
                "Spout receiver never saw {name} within 5 s"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(
            error.contains("format"),
            "expected the unsupported-format error, got: {error}"
        );
    }

    // Spout's sender map carries only what the sender declares. When the
    // declared size differs from the shared texture's real size, the receiver
    // must still read the real texture: staging sized from the declared values
    // makes CopyResource a silent no-op and returns blank pixels as a new
    // frame (#190).
    #[test]
    fn receive_rgba_uses_the_real_texture_size_not_the_declared_one() {
        use std::time::{Duration, Instant};

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        // Same logical colours as receive_rgba_returns_rgba_byte_order.
        let left_bgra = [50, 100, 200, 255];
        let right_bgra = [240, 150, 10, 255];
        let frame = split_frame(WIDTH, HEIGHT, left_bgra, right_bgra);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);

        let name = "etb-receive-rgba-declared-size-test";
        let c_name = CString::new(name).expect("sender name has no NUL");
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        // The sender enters Spout's sender map on its first send; then make it
        // declare half the real size.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            let overridden = unsafe {
                ffi::spout_debug_override_declared_size(c_name.as_ptr(), WIDTH / 2, HEIGHT / 2)
            };
            if overridden == 0 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "{name} never appeared in Spout's sender map within 5 s"
            );
            std::thread::sleep(Duration::from_millis(20));
        }

        let (pixels, width, height) = loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            match receiver.receive_rgba() {
                Ok(Some(received)) => break received,
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => panic!("no frame received from {name} within 5 s"),
                Err(e) => panic!("Spout receiver never connected to {name}: {e}"),
            }
        };

        assert_eq!(
            (width, height),
            (WIDTH, HEIGHT),
            "the frame must have the texture's real size, not the declared one"
        );
        let y = HEIGHT / 2;
        assert_eq!(
            rgba_at(&pixels, width, 8, y),
            [200, 100, 50, 255],
            "left half must hold the sent pixels"
        );
        assert_eq!(
            rgba_at(&pixels, width, WIDTH - 8, y),
            [10, 150, 240, 255],
            "right half must hold the sent pixels"
        );
    }

    // Electron imports only BGRA8 / RGBA8 UNORM (and RGBA16 FLOAT), so the
    // shared-texture receive path copies an sRGB sender into the UNORM member
    // of its family. Passing B8G8R8A8_UNORM_SRGB through made every frame of
    // an sRGB sender fail in Rust with "Unsupported DXGI_FORMAT" (#206).
    #[test]
    fn receive_shared_texture_reports_an_srgb_sender_as_unorm() {
        use std::time::{Duration, Instant};
        use windows::Win32::Graphics::Dxgi::Common::{
            DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_B8G8R8A8_UNORM_SRGB,
        };

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        let frame = split_frame(WIDTH, HEIGHT, [50, 100, 200, 255], [240, 150, 10, 255]);
        let source = SharedSourceTexture::with_format(
            &frame,
            WIDTH,
            HEIGHT,
            DXGI_FORMAT_B8G8R8A8_UNORM_SRGB,
            4,
        );

        let name = "etb-receive-shared-srgb-test";
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        // receive_shared_texture returns Ok(None) for "no new frame" and for
        // "staging (re)allocated", and Err while the sender is not yet in
        // Spout's sender map.
        let deadline = Instant::now() + Duration::from_secs(5);
        let info = loop {
            sender
                .send(source.raw_handle())
                .expect("send sRGB texture via Spout");
            match receiver.receive_shared_texture() {
                Ok(Some(info)) => break info,
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => panic!("no frame received from {name} within 5 s"),
                Err(e) => panic!("Spout receiver never connected to {name}: {e}"),
            }
        };
        close_shared_handle(info.nt_handle).expect("close the received NT handle");

        assert_eq!((info.width, info.height), (WIDTH, HEIGHT));
        assert_eq!(
            info.format, DXGI_FORMAT_B8G8R8A8_UNORM.0 as u32,
            "an sRGB sender must be reported as B8G8R8A8_UNORM"
        );
        assert_eq!(
            crate::pixel_format::dxgi_format_to_pixel_format(info.format),
            Ok("bgra")
        );
    }

    // The receive copy format for a typeless texture follows the typed format
    // the sender declares in the same group, and falls back to the UNORM /
    // FLOAT member only when the declaration does not help (#207). sRGB maps
    // onto UNORM (#206).
    #[test]
    fn copy_format_uses_the_declared_type_for_a_typeless_texture() {
        use windows::Win32::Graphics::Dxgi::Common::*;
        let pick = |real: DXGI_FORMAT, declared: DXGI_FORMAT| unsafe {
            ffi::spout_debug_copy_format(real.0 as u32, declared.0 as u32)
        };
        let id = |f: DXGI_FORMAT| f.0 as u32;

        // A typeless texture takes the declared typed member of its group.
        assert_eq!(
            pick(
                DXGI_FORMAT_R16G16B16A16_TYPELESS,
                DXGI_FORMAT_R16G16B16A16_UNORM
            ),
            id(DXGI_FORMAT_R16G16B16A16_UNORM)
        );
        assert_eq!(
            pick(
                DXGI_FORMAT_R16G16B16A16_TYPELESS,
                DXGI_FORMAT_R16G16B16A16_FLOAT
            ),
            id(DXGI_FORMAT_R16G16B16A16_FLOAT)
        );
        assert_eq!(
            pick(
                DXGI_FORMAT_B8G8R8A8_TYPELESS,
                DXGI_FORMAT_B8G8R8A8_UNORM_SRGB
            ),
            id(DXGI_FORMAT_B8G8R8A8_UNORM)
        );
        // No usable declaration (typeless, another group, unknown): the guess.
        assert_eq!(
            pick(
                DXGI_FORMAT_R16G16B16A16_TYPELESS,
                DXGI_FORMAT_R16G16B16A16_TYPELESS
            ),
            id(DXGI_FORMAT_R16G16B16A16_FLOAT)
        );
        assert_eq!(
            pick(
                DXGI_FORMAT_R16G16B16A16_TYPELESS,
                DXGI_FORMAT_B8G8R8A8_UNORM
            ),
            id(DXGI_FORMAT_R16G16B16A16_FLOAT)
        );
        assert_eq!(
            pick(DXGI_FORMAT_R8G8B8A8_TYPELESS, DXGI_FORMAT_UNKNOWN),
            id(DXGI_FORMAT_R8G8B8A8_UNORM)
        );
        // A typed texture keeps its own format whatever the sender declares.
        assert_eq!(
            pick(DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R8G8B8A8_UNORM),
            id(DXGI_FORMAT_B8G8R8A8_UNORM)
        );
        assert_eq!(
            pick(
                DXGI_FORMAT_R8G8B8A8_UNORM_SRGB,
                DXGI_FORMAT_R8G8B8A8_UNORM_SRGB
            ),
            id(DXGI_FORMAT_R8G8B8A8_UNORM)
        );
        assert_eq!(
            pick(DXGI_FORMAT_R8_UNORM, DXGI_FORMAT_R8_UNORM),
            id(DXGI_FORMAT_R8_UNORM)
        );
    }

    // A sender that shares its own texture can give it a mip chain. Our
    // copies have one mip, and CopyResource between textures with different
    // mip counts silently copies nothing, so the receiver returned blank
    // pixels as a new frame. It must copy mip 0 instead (#208).
    //
    // SpoutDX always shares a single-mip copy, so the test publishes its own
    // mipmapped texture in Spout's sender map.
    #[test]
    fn receive_rgba_reads_mip_0_of_a_mipmapped_sender_texture() {
        use std::time::{Duration, Instant};
        use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        // Same logical colours as receive_rgba_returns_rgba_byte_order.
        let frame = split_frame(WIDTH, HEIGHT, [50, 100, 200, 255], [240, 150, 10, 255]);
        let source = LegacySharedMipTexture::bgra(&frame, WIDTH, HEIGHT, 2);

        let name = "etb-receive-rgba-mipmapped-test";
        let c_name = CString::new(name).expect("sender name has no NUL");
        let publication = unsafe {
            ffi::spout_debug_publish_sender(
                c_name.as_ptr(),
                WIDTH,
                HEIGHT,
                source.legacy_handle(),
                DXGI_FORMAT_B8G8R8A8_UNORM.0 as u32,
            )
        };
        assert!(
            !publication.is_null(),
            "publish {name} in Spout's sender map"
        );
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        // The published sender keeps no frame count, so every poll after the
        // staging allocation reads the texture.
        let deadline = Instant::now() + Duration::from_secs(5);
        let received = loop {
            match receiver.receive_rgba() {
                Ok(Some(received)) => break Ok(received),
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => break Err(format!("no frame received from {name} within 5 s")),
                Err(e) => break Err(format!("Spout receiver never connected to {name}: {e}")),
            }
        };
        receiver.destroy();
        unsafe { ffi::spout_debug_unpublish_sender(publication, c_name.as_ptr()) };
        let (pixels, width, height) = received.unwrap_or_else(|e| panic!("{e}"));

        assert_eq!((width, height), (WIDTH, HEIGHT));
        let y = HEIGHT / 2;
        assert_eq!(
            rgba_at(&pixels, width, 8, y),
            [200, 100, 50, 255],
            "left half must hold mip 0's pixels"
        );
        assert_eq!(
            rgba_at(&pixels, width, WIDTH - 8, y),
            [10, 150, 240, 255],
            "right half must hold mip 0's pixels"
        );
    }

    /// Publish a 4x multisampled sRGB texture cleared to opaque blue as a
    /// Spout sender. When this device cannot create or share one, the test
    /// is skipped (None, with the reason printed) so a local GPU without the
    /// capability does not fail the suite — unless `ETB_REQUIRE_MSAA_TESTS=1`
    /// (set by platform-smoke), where a skip would hide that the resolve path
    /// never ran, so it panics with the reason instead.
    fn publish_msaa_srgb_sender(
        name: &str,
        width: u32,
        height: u32,
    ) -> Option<(LegacySharedMsaaTexture, *mut std::ffi::c_void, CString)> {
        use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM_SRGB;
        let source = match LegacySharedMsaaTexture::cleared(
            width,
            height,
            DXGI_FORMAT_B8G8R8A8_UNORM_SRGB,
            4,
            [0.0, 0.0, 1.0, 1.0],
        ) {
            Ok(source) => source,
            Err(e) if std::env::var("ETB_REQUIRE_MSAA_TESTS").as_deref() == Ok("1") => {
                panic!("{name}: ETB_REQUIRE_MSAA_TESTS=1 but the MSAA sender cannot be set up: {e}")
            }
            Err(e) => {
                eprintln!("skipped {name}: {e}");
                return None;
            }
        };
        let c_name = CString::new(name).expect("sender name has no NUL");
        let publication = unsafe {
            ffi::spout_debug_publish_sender(
                c_name.as_ptr(),
                width,
                height,
                source.legacy_handle(),
                DXGI_FORMAT_B8G8R8A8_UNORM_SRGB.0 as u32,
            )
        };
        assert!(
            !publication.is_null(),
            "publish {name} in Spout's sender map"
        );
        eprintln!("{name}: published a 4x multisampled sRGB sender");
        Some((source, publication, c_name))
    }

    // A multisampled sRGB sender cannot be resolved straight into the UNORM
    // copies (#219) nor into the CPU staging texture. It is resolved as sRGB
    // into an intermediate texture and then copied, so the RGBA readback
    // returns the cleared colour instead of failing with -3.
    #[test]
    fn receive_rgba_resolves_a_multisampled_srgb_sender() {
        use std::time::{Duration, Instant};

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        let name = "etb-receive-rgba-msaa-srgb-test";
        let Some((_source, publication, c_name)) = publish_msaa_srgb_sender(name, WIDTH, HEIGHT)
        else {
            return;
        };
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        let deadline = Instant::now() + Duration::from_secs(5);
        let received = loop {
            match receiver.receive_rgba() {
                Ok(Some(received)) => break Ok(received),
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => break Err(format!("no frame received from {name} within 5 s")),
                Err(e) => break Err(format!("receive_rgba from {name} kept failing: {e}")),
            }
        };
        receiver.destroy();
        unsafe { ffi::spout_debug_unpublish_sender(publication, c_name.as_ptr()) };
        let (pixels, width, height) = received.unwrap_or_else(|e| panic!("{e}"));

        assert_eq!((width, height), (WIDTH, HEIGHT));
        assert_eq!(
            rgba_at(&pixels, width, WIDTH / 2, HEIGHT / 2),
            [0, 0, 255, 255],
            "the resolved frame must hold the cleared colour"
        );
    }

    // The GPU receive path resolves the same sender through the intermediate
    // texture and reports it as B8G8R8A8_UNORM, like a single-sample sRGB
    // sender (#206), instead of failing with -3.
    #[test]
    fn receive_shared_texture_resolves_a_multisampled_srgb_sender() {
        use std::time::{Duration, Instant};
        use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        let name = "etb-receive-shared-msaa-srgb-test";
        let Some((_source, publication, c_name)) = publish_msaa_srgb_sender(name, WIDTH, HEIGHT)
        else {
            return;
        };
        let receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        let deadline = Instant::now() + Duration::from_secs(5);
        let info = loop {
            match receiver.receive_shared_texture() {
                Ok(Some(info)) => break Ok(info),
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => break Err(format!("no frame received from {name} within 5 s")),
                Err(e) => {
                    break Err(format!(
                        "receive_shared_texture from {name} kept failing: {e}"
                    ))
                }
            }
        };
        unsafe { ffi::spout_debug_unpublish_sender(publication, c_name.as_ptr()) };
        let info = info.unwrap_or_else(|e| panic!("{e}"));
        close_shared_handle(info.nt_handle).expect("close the received NT handle");

        assert_eq!((info.width, info.height), (WIDTH, HEIGHT));
        assert_eq!(
            info.format, DXGI_FORMAT_B8G8R8A8_UNORM.0 as u32,
            "a multisampled sRGB sender must be reported as B8G8R8A8_UNORM"
        );
    }

    // The sender preview tap is documented as tightly packed RGBA, like
    // `receiveFrame()`. A B8G8R8A8 frame sent with the tap set must reach the
    // callback with R and B in place. The preview is a mip level, so columns
    // near the left/right boundary are blended; sample well inside each half.
    #[test]
    fn preview_tap_returns_rgba_byte_order() {
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        const WIDTH: u32 = 64;
        const HEIGHT: u32 = 32;
        // Same logical colours as receive_rgba_returns_rgba_byte_order.
        let left_bgra = [50, 100, 200, 255];
        let right_bgra = [240, 150, 10, 255];
        let frame = split_frame(WIDTH, HEIGHT, left_bgra, right_bgra);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);

        let mut sender =
            Sender::new("etb-preview-rgba-order-test", WIDTH, HEIGHT).expect("create Spout sender");
        let latest: Arc<Mutex<Option<(Vec<u8>, u32, u32)>>> = Arc::new(Mutex::new(None));
        let sink = Arc::clone(&latest);
        sender
            .set_preview(
                WIDTH / 2,
                HEIGHT / 2,
                Some(Box::new(move |rgba, width, height| {
                    *sink.lock().unwrap() = Some((rgba.to_vec(), width, height));
                })),
            )
            .expect("set preview tap");

        // The readback is asynchronous (staging ring, Map DO_NOT_WAIT), so
        // keep sending and polling until the callback has fired.
        let deadline = Instant::now() + Duration::from_secs(5);
        let (pixels, width, height) = loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            sender.poll_preview();
            if let Some(preview) = latest.lock().unwrap().take() {
                break preview;
            }
            assert!(Instant::now() < deadline, "no preview delivered within 5 s");
            std::thread::sleep(Duration::from_millis(20));
        };

        assert_eq!((width, height), (WIDTH / 2, HEIGHT / 2));
        assert_eq!(pixels.len(), (width * height * 4) as usize);
        let y = height / 2;
        assert_eq!(
            rgba_at(&pixels, width, 2, y),
            [200, 100, 50, 255],
            "left half must be RGBA"
        );
        assert_eq!(
            rgba_at(&pixels, width, width - 3, y),
            [10, 150, 240, 255],
            "right half must be RGBA"
        );
    }

    // ---- #326 / #327: the Sender and Receiver wrappers end to end.

    /// Send `source` from `sender` until `receiver` has read one frame back,
    /// so the receiver is connected when this returns.
    fn receive_one_frame(
        sender: &Sender,
        receiver: &mut receiver::Receiver,
        source: &SharedSourceTexture,
        name: &str,
    ) {
        use std::time::{Duration, Instant};
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            match receiver.receive_rgba() {
                Ok(Some(_)) => return,
                Ok(None) | Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Ok(None) => panic!("no frame received from {name} within 5 s"),
                Err(e) => panic!("Spout receiver never connected to {name}: {e}"),
            }
        }
    }

    fn listed_sender_names() -> Vec<String> {
        let json = receiver::list_senders_json().expect("list Spout senders");
        let parsed: serde_json::Value = serde_json::from_str(&json).expect("sender list is JSON");
        parsed
            .as_array()
            .expect("sender list is a JSON array")
            .iter()
            .filter_map(|entry| entry["name"].as_str().map(str::to_string))
            .collect()
    }

    #[test]
    fn send_rgba_is_refused_on_windows() {
        let sender = Sender::new("etb-send-rgba-stub-test", 4, 4).expect("create Spout sender");
        let err = sender
            .send_rgba(&[0; 64], 4, 4, 16)
            .expect_err("send_rgba is not implemented on Windows");
        assert!(err.contains("not yet implemented"), "got: {err}");
    }

    #[test]
    fn resize_succeeds_on_a_live_sender() {
        let sender = Sender::new("etb-resize-test", 4, 4).expect("create Spout sender");
        sender.resize(8, 8).expect("resize a live sender");
    }

    #[test]
    fn close_shared_handle_refuses_a_null_handle() {
        let err = close_shared_handle(0).expect_err("a null handle must be refused");
        assert!(err.contains("null"), "got: {err}");
    }

    // Without a preview tap nothing is ever pending (the C side returns 0
    // before polling), so `poll_preview` must report false.
    #[test]
    fn poll_preview_reports_nothing_pending_without_a_tap() {
        let sender = Sender::new("etb-poll-preview-idle-test", 4, 4).expect("create Spout sender");
        assert!(!sender.poll_preview());
    }

    // A sender appears in the Spout sender list once it has sent a frame, and
    // dropping it releases the name (`Drop` -> `spout_bridge_destroy` ->
    // `ReleaseSender`).
    #[test]
    fn list_senders_json_lists_a_live_sender_until_it_is_dropped() {
        use std::time::{Duration, Instant};
        const WIDTH: u32 = 16;
        const HEIGHT: u32 = 16;
        let frame = split_frame(WIDTH, HEIGHT, [0, 0, 255, 255], [0, 255, 0, 255]);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);
        let name = "etb-list-senders-test";

        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            if listed_sender_names().iter().any(|n| n == name) {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "{name} never appeared in the sender list"
            );
            std::thread::sleep(Duration::from_millis(20));
        }

        drop(sender);
        assert!(
            !listed_sender_names().iter().any(|n| n == name),
            "a dropped sender must leave the Spout sender list"
        );
    }

    #[test]
    fn receiver_reports_its_sender_name() {
        let receiver =
            receiver::Receiver::new("etb-receiver-name-test").expect("create Spout receiver");
        assert_eq!(receiver.sender_name(), "etb-receiver-name-test");
    }

    // A receiver whose sender never appeared is not connected and cannot read
    // a frame.
    #[test]
    fn receiver_without_a_sender_is_not_connected() {
        let mut receiver =
            receiver::Receiver::new("etb-receiver-no-sender-test").expect("create Spout receiver");
        assert!(!receiver.is_connected());
        let err = receiver
            .receive_rgba()
            .expect_err("no sender means not connected");
        assert!(err.contains("not connected"), "got: {err}");
    }

    // Once a frame has been read the receiver is connected and Spout flags the
    // frame as new; `destroy` releases the native receiver, after which it is
    // neither connected nor able to read.
    #[test]
    fn receiver_is_connected_after_a_frame_until_destroyed() {
        const WIDTH: u32 = 16;
        const HEIGHT: u32 = 16;
        let frame = split_frame(WIDTH, HEIGHT, [10, 20, 30, 255], [40, 50, 60, 255]);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);
        let name = "etb-receiver-connected-test";
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        receive_one_frame(&sender, &mut receiver, &source, name);
        assert!(receiver.is_connected(), "connected after reading a frame");
        assert!(
            receiver.has_new_frame(),
            "the frame just read is flagged new"
        );

        receiver.destroy();
        assert!(
            !receiver.is_connected(),
            "destroyed receiver is not connected"
        );
        assert!(!receiver.has_new_frame(), "destroyed receiver has no frame");
        assert!(
            receiver
                .receive_rgba()
                .expect("destroyed receive is not an error")
                .is_none(),
            "destroyed receiver reads nothing"
        );
    }

    // The push path: a subscribed callback receives the sender's frames as
    // NT handles, which the test closes as the sink must.
    #[test]
    fn set_frame_callback_delivers_pushed_frames() {
        use crate::push_rejection::PushEvent;
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        const WIDTH: u32 = 16;
        const HEIGHT: u32 = 16;
        let frame = split_frame(WIDTH, HEIGHT, [10, 20, 30, 255], [40, 50, 60, 255]);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);
        let name = "etb-receiver-push-test";
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let mut receiver = receiver::Receiver::new(name).expect("create Spout receiver");

        let (tx, rx) = mpsc::channel::<(u32, u32)>();
        let tx = std::sync::Mutex::new(tx);
        receiver.set_frame_callback(Some(Box::new(move |event| {
            if let PushEvent::Frame(info) = event {
                let _ = close_shared_handle(info.nt_handle);
                let _ = tx.lock().unwrap().send((info.width, info.height));
            }
        })));

        let deadline = Instant::now() + Duration::from_secs(5);
        let size = loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture via Spout");
            if let Ok(size) = rx.recv_timeout(Duration::from_millis(20)) {
                break size;
            }
            assert!(
                Instant::now() < deadline,
                "no pushed frame from {name} within 5 s"
            );
        };
        assert_eq!(size, (WIDTH, HEIGHT));
        receiver.set_frame_callback(None);
    }

    // ---- #331: `Drop for Receiver` must destroy the native receiver. Skipping
    // it would leave the push worker calling into a freed callback box.

    #[test]
    fn dropping_a_receiver_destroys_the_native_receiver() {
        let receiver =
            receiver::Receiver::new("etb-receiver-drop-test").expect("create Spout receiver");
        let handle = receiver.native_handle().expect("live receiver handle");
        let id = unsafe { ffi::spout_debug_receiver_id(handle) };
        assert_ne!(id, 0);
        assert_eq!(unsafe { ffi::spout_debug_receiver_id_is_live(id) }, 1);

        drop(receiver);

        assert_eq!(
            unsafe { ffi::spout_debug_receiver_id_is_live(id) },
            0,
            "drop destroys the native receiver"
        );
    }

    #[test]
    fn destroy_unregisters_the_native_receiver_once() {
        let mut receiver =
            receiver::Receiver::new("etb-receiver-destroy-test").expect("create Spout receiver");
        let id = unsafe { ffi::spout_debug_receiver_id(receiver.native_handle().expect("live")) };

        receiver.destroy();
        assert_eq!(unsafe { ffi::spout_debug_receiver_id_is_live(id) }, 0);
        receiver.destroy(); // no-op, no double destroy
        assert!(receiver.native_handle().is_none());
        assert_eq!(
            unsafe { ffi::spout_debug_receiver_id(std::ptr::null_mut()) },
            0
        );
    }

    // ---- #332: `poll_preview` reports a readback that is still pending, so
    // the JS bridge keeps polling and the last preview frame of a sender that
    // stops sending is still delivered. The debug hold stands in for a GPU
    // copy that has not finished yet.
    #[test]
    fn poll_preview_reports_a_pending_readback_until_it_is_delivered() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        const WIDTH: u32 = 16;
        const HEIGHT: u32 = 16;
        let frame = split_frame(WIDTH, HEIGHT, [10, 20, 30, 255], [40, 50, 60, 255]);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);
        let mut sender =
            Sender::new("etb-poll-preview-pending-test", WIDTH, HEIGHT).expect("create sender");
        let delivered = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&delivered);
        sender
            .set_preview(
                WIDTH / 2,
                HEIGHT / 2,
                Some(Box::new(move |_rgba, _w, _h| {
                    count.fetch_add(1, Ordering::SeqCst);
                })),
            )
            .expect("set preview tap");

        assert_eq!(
            unsafe { ffi::spout_debug_hold_preview(sender.handle, 1) },
            0
        );
        // The send queues one readback into the staging ring.
        sender
            .send(source.raw_handle())
            .expect("send shared texture via Spout");
        assert!(sender.poll_preview(), "a held readback is still pending");
        assert_eq!(delivered.load(Ordering::SeqCst), 0);

        assert_eq!(
            unsafe { ffi::spout_debug_hold_preview(sender.handle, 0) },
            0
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while sender.poll_preview() {
            assert!(Instant::now() < deadline, "readback never completed");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            delivered.load(Ordering::SeqCst),
            1,
            "the pending readback is delivered once polling reports nothing pending"
        );
        assert_eq!(
            unsafe { ffi::spout_debug_hold_preview(std::ptr::null_mut(), 1) },
            -1
        );
    }
}
