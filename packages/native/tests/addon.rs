//! Runs `tests/addon/main.cjs` in Electron against the addon this crate
//! builds, so the napi wiring in `src/lib.rs` is exercised by `cargo test` —
//! and therefore by cargo-mutants, which decides killed / missed from
//! `cargo test` alone (#318).
//!
//! The crate is `cdylib` only, so `cargo test` never builds the addon for an
//! integration test. This test builds it with a nested `cargo build --lib`
//! (same profile and target dir; Cargo has released its lock by the time
//! tests run), copies it next to nothing else as a `.node` file, and starts
//! Electron with it.
//!
//! macOS only: the receiver checks need Syphon discovery, which runs on the
//! main thread's CFRunLoop (Electron has one, plain Node does not). Windows
//! is covered by #243. Needs `pnpm install` (for Electron in
//! packages/example).
#![cfg(target_os = "macos")]

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const MANIFEST_DIR: &str = env!("CARGO_MANIFEST_DIR");
const TIMEOUT: Duration = Duration::from_secs(180);

/// Build the cdylib and return its path, from Cargo's JSON messages.
fn build_addon() -> PathBuf {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let mut command = Command::new(cargo);
    command.args([
        "build",
        "--lib",
        "--message-format=json-render-diagnostics",
        "--manifest-path",
        &format!("{MANIFEST_DIR}/Cargo.toml"),
    ]);
    if !cfg!(debug_assertions) {
        command.arg("--release");
    }
    let output = command
        .stderr(Stdio::inherit())
        .output()
        .expect("run cargo build");
    assert!(output.status.success(), "cargo build --lib failed");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| line.contains(r#""reason":"compiler-artifact""#))
        .filter(|line| line.contains(r#""cdylib""#))
        .find_map(dylib_path)
        .expect("cargo build reported no cdylib")
}

/// The `.dylib` entry of a compiler-artifact message's `filenames`.
fn dylib_path(message: &str) -> Option<PathBuf> {
    let value: serde_json::Value = serde_json::from_str(message).ok()?;
    value["filenames"]
        .as_array()?
        .iter()
        .filter_map(|name| name.as_str())
        .find(|name| name.ends_with(".dylib"))
        .map(PathBuf::from)
}

/// Electron from packages/example (`electron/path.txt` names the binary).
fn electron_binary() -> PathBuf {
    let package = Path::new(MANIFEST_DIR).join("../example/node_modules/electron");
    let relative = std::fs::read_to_string(package.join("path.txt"))
        .expect("Electron is not installed in packages/example: run `pnpm install`");
    package.join("dist").join(relative.trim())
}

/// Copy the addon to a `.node` file Node's `require` accepts.
fn stage_addon(dylib: &Path) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("addon-test");
    std::fs::create_dir_all(&dir).expect("create addon-test dir");
    let node = dir.join("texture_bridge.node");
    std::fs::copy(dylib, &node).expect("copy the addon");
    node
}

/// Wait for Electron, killing it if it outlives `TIMEOUT`.
fn run_bounded(mut command: Command) -> Output {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start Electron");
    let start = Instant::now();
    while child.try_wait().expect("poll Electron").is_none() {
        if start.elapsed() > TIMEOUT {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    child.wait_with_output().expect("collect Electron output")
}

#[test]
fn napi_wiring_behaves_in_electron() {
    let addon = stage_addon(&build_addon());
    let script = Path::new(MANIFEST_DIR).join("tests/addon/main.cjs");
    let mut command = Command::new(electron_binary());
    command
        .arg("--js-flags=--expose-gc")
        .arg(&script)
        .env("TEXTURE_BRIDGE_ADDON", &addon)
        .env("ELECTRON_ENABLE_LOGGING", "0")
        .env_remove("ELECTRON_RUN_AS_NODE")
        // The staged .node has no rpath to vendor/; let dyld find Syphon there.
        .env(
            "DYLD_FALLBACK_FRAMEWORK_PATH",
            Path::new(MANIFEST_DIR).join("../../vendor"),
        );
    let output = run_bounded(command);
    let stdout = String::from_utf8_lossy(&output.stdout);
    println!("{stdout}");
    assert!(
        output.status.success(),
        "addon checks failed ({:?}):\n{stdout}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
}
