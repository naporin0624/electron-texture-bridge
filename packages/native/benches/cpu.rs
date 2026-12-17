//! GPU-free per-frame code. The pre-push hook compares these against the
//! merge-base (scripts/bench/native-bench.mts); ids are `Bench-Accept` names,
//! so rename an id when you change what it measures.
//!
//! The crate is a cdylib, so the sources are included with `#[path]` instead
//! of linked (see `link_benches` in build.rs).

use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion};

#[allow(dead_code, unused_imports)]
#[path = "../src/preview_gate.rs"]
mod preview_gate;

#[allow(dead_code, unused_imports)]
#[path = "../src/pixel_format.rs"]
mod pixel_format;

// receiver.rs maps its native callbacks onto these push events.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/push_rejection.rs"]
mod push_rejection;

// receiver.rs keeps its native handle and callback in this slot.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/receiver_slot.rs"]
mod receiver_slot;

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/sender_list.rs"]
mod sender_list;

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/types.rs"]
mod types;

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/mac/mod.rs"]
mod mac;

/// 10 s of preview frames at 60 fps: one gate call is a few ns, too short to
/// measure steadily on its own.
const FRAMES: usize = 600;

/// lib.rs `PREVIEW_QUEUE_SIZE`.
const PREVIEW_QUEUE_SIZE: usize = 2;

fn preview_gate(c: &mut Criterion) {
    let gate = preview_gate::PreviewGate::new(PREVIEW_QUEUE_SIZE);
    assert!(gate.try_acquire(), "an empty gate must admit a frame");
    gate.release();
    c.bench_function("preview_gate/try_acquire+release 600 frames", |b| {
        b.iter(|| {
            for _ in 0..FRAMES {
                let gate = black_box(&gate);
                assert!(gate.try_acquire());
                gate.release();
            }
        })
    });
}

fn pixel_format(c: &mut Criterion) {
    // DXGI_FORMAT B8G8R8A8 (Electron's paint format), R8G8B8A8, R16G16B16A16_FLOAT.
    let formats = [87u32, 28, 10];
    for format in formats {
        assert!(pixel_format::dxgi_format_to_pixel_format(format).is_ok());
    }
    c.bench_function("pixel_format/dxgi_format_to_pixel_format 600 frames", |b| {
        b.iter(|| {
            for format in formats.iter().cycle().take(FRAMES) {
                let name = pixel_format::dxgi_format_to_pixel_format(black_box(*format));
                black_box(name.expect("supported format"));
            }
        })
    });
}

#[cfg(target_os = "macos")]
fn convert_bgra_to_rgba(c: &mut Criterion) {
    // 1080p: the default paint size and the receiver's first allocation.
    const WIDTH: usize = 1920;
    const HEIGHT: usize = 1080;
    let src: Vec<u8> = [50u8, 100, 200, 255].repeat(WIDTH * HEIGHT);
    let mut dst = vec![0u8; src.len()];
    mac::test_support::convert_bgra_to_rgba(&src, &mut dst);
    assert_eq!(
        dst[..4],
        [200, 100, 50, 255],
        "the swizzle must produce RGBA"
    );
    c.bench_function("syphon/convert_bgra_to_rgba 1080p", |b| {
        b.iter(|| mac::test_support::convert_bgra_to_rgba(black_box(&src), black_box(&mut dst)))
    });
}

#[cfg(not(target_os = "macos"))]
fn convert_bgra_to_rgba(_: &mut Criterion) {}

criterion_group!(benches, preview_gate, pixel_format, convert_bgra_to_rgba);
criterion_main!(benches);
