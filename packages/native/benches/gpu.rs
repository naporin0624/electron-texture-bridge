//! The send paths a paint takes: Syphon `send_surface` (macOS) and Spout
//! `send` (Windows), at the default paint size. The pre-push hook compares
//! these against the merge-base with a larger delta than benches/cpu.rs (see
//! `deltaForTarget` in scripts/bench/native-ab.mts). Ids are `Bench-Accept`
//! names, so rename an id when you change what it measures.
//!
//! The crate is a cdylib, so the sources are included with `#[path]` instead
//! of linked (see `link_benches` in build.rs). The fixtures come from
//! `#[cfg(test)]` modules; cargo builds benches with `--cfg test`.

// receiver.rs maps its native callbacks onto these push events.
#[cfg(any(target_os = "macos", target_os = "windows"))]
#[allow(dead_code, unused_imports)]
#[path = "../src/push_rejection.rs"]
mod push_rejection;

// receiver.rs keeps its native handle and callback in this slot.
#[cfg(any(target_os = "macos", target_os = "windows"))]
#[allow(dead_code, unused_imports)]
#[path = "../src/receiver_slot.rs"]
mod receiver_slot;

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[allow(dead_code, unused_imports)]
#[path = "../src/sender_list.rs"]
mod sender_list;

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[allow(dead_code, unused_imports)]
#[path = "../src/types.rs"]
mod types;

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/mac/mod.rs"]
mod mac;

#[cfg(target_os = "windows")]
#[allow(dead_code, unused_imports)]
#[path = "../src/win/mod.rs"]
mod win;

/// 1080p: the default paint size of the offscreen window.
#[cfg(any(target_os = "macos", target_os = "windows"))]
const WIDTH: u32 = 1920;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const HEIGHT: u32 = 1080;

#[cfg(target_os = "macos")]
fn send(c: &mut criterion::Criterion) {
    use mac::test_support::{bgra, TestSurface};

    let sender = mac::Sender::new("etb-bench-send-surface").expect("create Syphon sender");
    let surface = TestSurface::split(
        WIDTH,
        HEIGHT,
        bgra(200, 100, 50, 255),
        bgra(10, 150, 240, 255),
    );
    sender
        .send_surface(surface.addr(), WIDTH, HEIGHT)
        .expect("send surface");
    c.bench_function("syphon/send_surface 1080p", |b| {
        b.iter(|| {
            sender
                .send_surface(surface.addr(), WIDTH, HEIGHT)
                .expect("send surface")
        })
    });
}

#[cfg(target_os = "windows")]
fn send(c: &mut criterion::Criterion) {
    use win::test_support::SharedSourceTexture;

    // B, G, R, A: Electron's paint texture is DXGI_FORMAT_B8G8R8A8_UNORM.
    let frame: Vec<u8> = [50u8, 100, 200, 255].repeat((WIDTH * HEIGHT) as usize);
    let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);
    let sender = win::Sender::new("etb-bench-send", WIDTH, HEIGHT).expect("create Spout sender");
    sender
        .send(source.raw_handle())
        .expect("send shared texture");
    c.bench_function("spout/send 1080p", |b| {
        b.iter(|| {
            sender
                .send(source.raw_handle())
                .expect("send shared texture")
        })
    });
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
criterion::criterion_group!(benches, send);
#[cfg(any(target_os = "macos", target_os = "windows"))]
criterion::criterion_main!(benches);

/// No GPU backend on other platforms: nothing to measure.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn main() {}
