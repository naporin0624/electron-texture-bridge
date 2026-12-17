//! A frame sent and read back as RGBA in-process: Syphon `send_rgba` →
//! `receive_rgba` (macOS) and Spout `send` → `receive_rgba` (Windows), with a
//! receiver connected straight to the sender. It crosses the GPU, a Syphon /
//! Spout notification and a CPU readback, so it is the noisiest target: the
//! pre-push hook gives it the largest delta (see `deltaForTarget` in
//! scripts/bench/native-ab.mts). Ids are `Bench-Accept` names, so rename an
//! id when you change what it measures.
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

/// A frame that does not arrive by then means the fixture is broken, not slow.
#[cfg(any(target_os = "macos", target_os = "windows"))]
const FRAME_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// One iteration takes about a millisecond, so every sample gets the same
/// number of iterations instead of criterion's 1, 2, 3… ramp, whose first
/// samples hold one or two iterations.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn flat_group<'a>(
    c: &'a mut criterion::Criterion,
    name: &str,
) -> criterion::BenchmarkGroup<'a, criterion::measurement::WallTime> {
    let mut group = c.benchmark_group(name);
    group.sampling_mode(criterion::SamplingMode::Flat);
    group
}

#[cfg(target_os = "macos")]
mod syphon {
    use super::mac::test_support::receiver_for;
    use super::mac::{receiver::Receiver, Sender};
    use super::{flat_group, FRAME_TIMEOUT, HEIGHT, WIDTH};
    use criterion::Criterion;
    use std::time::Instant;

    /// Spin (no sleep: a sleep would quantize the latency) until the frame
    /// sent last arrives, and return it.
    fn wait_for_frame(receiver: &Receiver) -> (Vec<u8>, u32, u32) {
        let deadline = Instant::now() + FRAME_TIMEOUT;
        while !receiver.has_new_frame() {
            assert!(
                Instant::now() < deadline,
                "no frame within {FRAME_TIMEOUT:?}"
            );
            std::hint::spin_loop();
        }
        receiver
            .receive_rgba()
            .expect("receiver is connected")
            .expect("a new frame was flagged")
    }

    /// Send until one frame comes back, so the receiver has sized its
    /// buffer before the measurement starts. Checks the frame is RGBA.
    fn connect(sender: &Sender, receiver: &Receiver, frame: &[u8]) {
        let deadline = Instant::now() + FRAME_TIMEOUT;
        loop {
            sender
                .send_rgba(frame, WIDTH, HEIGHT, WIDTH * 4)
                .expect("send frame");
            if receiver.has_new_frame() {
                if let Some((pixels, width, height)) = receiver.receive_rgba().expect("receive") {
                    assert_eq!((width, height), (WIDTH, HEIGHT));
                    assert_eq!(pixels[..4], [200, 100, 50, 255], "received RGBA");
                    return;
                }
            }
            assert!(Instant::now() < deadline, "receiver never connected");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    pub fn round_trip(c: &mut Criterion) {
        let sender = Sender::new("etb-bench-round-trip").expect("create Syphon sender");
        let receiver = receiver_for(&sender);
        // B, G, R, A: send_rgba fills a BGRA IOSurface as is.
        let frame: Vec<u8> = [50u8, 100, 200, 255].repeat((WIDTH * HEIGHT) as usize);
        connect(&sender, &receiver, &frame);
        let mut group = flat_group(c, "syphon");
        group.bench_function("send_rgba+receive_rgba 1080p", |b| {
            b.iter(|| {
                sender
                    .send_rgba(&frame, WIDTH, HEIGHT, WIDTH * 4)
                    .expect("send frame");
                let (pixels, _, _) = wait_for_frame(&receiver);
                assert_eq!(pixels.len(), frame.len());
                pixels
            })
        });
        group.finish();
    }
}

#[cfg(target_os = "windows")]
mod spout {
    use super::win::test_support::SharedSourceTexture;
    use super::win::{receiver::Receiver, Sender};
    use super::{flat_group, FRAME_TIMEOUT, HEIGHT, WIDTH};
    use criterion::Criterion;
    use std::time::Instant;

    /// Spin (no sleep: a sleep would quantize the latency) until a frame
    /// arrives. `Err` is tolerated only until the deadline: the receiver
    /// reports "not connected" until the sender shows up in Spout's map.
    fn wait_for_frame(receiver: &mut Receiver) -> (Vec<u8>, u32, u32) {
        let deadline = Instant::now() + FRAME_TIMEOUT;
        loop {
            if let Ok(Some(frame)) = receiver.receive_rgba() {
                return frame;
            }
            assert!(
                Instant::now() < deadline,
                "no frame within {FRAME_TIMEOUT:?}"
            );
            std::hint::spin_loop();
        }
    }

    pub fn round_trip(c: &mut Criterion) {
        // B, G, R, A: Electron's paint texture is DXGI_FORMAT_B8G8R8A8_UNORM.
        let frame: Vec<u8> = [50u8, 100, 200, 255].repeat((WIDTH * HEIGHT) as usize);
        let source = SharedSourceTexture::bgra(&frame, WIDTH, HEIGHT);
        let name = "etb-bench-round-trip";
        let sender = Sender::new(name, WIDTH, HEIGHT).expect("create Spout sender");
        let mut receiver = Receiver::new(name).expect("create Spout receiver");
        // Resend until one frame lands: the first polls size the staging
        // texture and the receiver's buffer.
        let deadline = Instant::now() + FRAME_TIMEOUT;
        loop {
            sender
                .send(source.raw_handle())
                .expect("send shared texture");
            if let Ok(Some((pixels, width, height))) = receiver.receive_rgba() {
                assert_eq!((width, height), (WIDTH, HEIGHT));
                assert_eq!(pixels[..4], [200, 100, 50, 255], "received RGBA");
                break;
            }
            assert!(Instant::now() < deadline, "receiver never connected");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let mut group = flat_group(c, "spout");
        group.bench_function("send+receive_rgba 1080p", |b| {
            b.iter(|| {
                sender
                    .send(source.raw_handle())
                    .expect("send shared texture");
                let (pixels, _, _) = wait_for_frame(&mut receiver);
                assert_eq!(pixels.len(), frame.len());
                pixels
            })
        });
        group.finish();
    }
}

#[cfg(target_os = "macos")]
criterion::criterion_group!(benches, syphon::round_trip);
#[cfg(target_os = "windows")]
criterion::criterion_group!(benches, spout::round_trip);

#[cfg(any(target_os = "macos", target_os = "windows"))]
criterion::criterion_main!(benches);

/// No GPU backend on other platforms: nothing to measure.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn main() {}
