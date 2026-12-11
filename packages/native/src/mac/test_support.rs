//! Fixtures shared by the unit tests and `benches/` (cargo builds benches
//! with `--cfg test`, and they include this module through `#[path]`).

use super::{close_shared_iosurface, ffi, receiver::Receiver, Sender};

/// Little-endian BGRA packing used by `syphon_debug_create_split_iosurface`.
pub const fn bgra(r: u32, g: u32, b: u32, a: u32) -> u32 {
    b | (g << 8) | (r << 16) | (a << 24)
}

/// A BGRA IOSurface standing in for Electron's paint surface: the top half
/// is `top`, the bottom half `bottom`. Released on drop.
pub struct TestSurface(ffi::IOSurfaceRef);

impl TestSurface {
    pub fn split(width: u32, height: u32, top: u32, bottom: u32) -> Self {
        let ptr = unsafe { ffi::syphon_debug_create_split_iosurface(width, height, top, bottom) };
        assert!(!ptr.is_null(), "create test IOSurface");
        Self(ptr)
    }

    pub fn addr(&self) -> u64 {
        self.0 as u64
    }
}

impl Drop for TestSurface {
    fn drop(&mut self) {
        let _ = close_shared_iosurface(self.0 as u64);
    }
}

/// A receiver connected straight to `sender`'s server. `Receiver::new` looks
/// the server up in SyphonServerDirectory, which only fills on the main
/// thread's run loop (never run under cargo test or cargo bench).
pub fn receiver_for(sender: &Sender) -> Receiver {
    Receiver::from_handle(unsafe { ffi::syphon_debug_receiver_create_for_server(sender.handle) })
        .expect("create Syphon receiver for the in-process server")
}

/// The CPU swizzle `syphon_receiver_receive_rgba` runs on every row of a
/// BGRA frame.
pub fn convert_bgra_to_rgba(src: &[u8], dst: &mut [u8]) {
    assert_eq!(src.len(), dst.len(), "src and dst must be the same size");
    assert_eq!(src.len() % 4, 0, "BGRA is 4 bytes per pixel");
    let pixels = u32::try_from(src.len() / 4).expect("frame fits in u32 pixels");
    unsafe { ffi::syphon_convert_bgra_to_rgba(src.as_ptr(), dst.as_mut_ptr(), pixels) };
}
