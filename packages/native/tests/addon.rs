//! Runs `tests/addon/main.cjs` in Electron against the addon this crate
//! builds, so the napi wiring in `src/lib.rs` is exercised by `cargo test` —
//! and therefore by cargo-mutants, which decides killed / missed from
//! `cargo test` alone (#318).
//!
//! The crate is `cdylib` only, so `cargo test` never builds the addon for an
//! integration test. This test builds it with a nested `cargo build --lib`
//! (same profile; Cargo has released its lock by the time tests run) and
//! starts Electron with a `.node` copy of it. The nested build writes to the
//! default target dir or `CARGO_TARGET_DIR`; a `--target-dir` given to the
//! outer `cargo test` on the command line does not reach it.
//!
//! macOS only: the receiver checks need Syphon discovery, which runs on the
//! main thread's CFRunLoop (Electron has one, plain Node does not). Windows
//! is covered by #243. Needs `pnpm install` (for Electron in
//! packages/example).
//!
//! Local only: CI and the release workflows run `cargo test --lib`, so this
//! test never runs on a hosted runner.
#![cfg(target_os = "macos")]

use std::fs::File;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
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

/// Scratch dir for the staged addon and Electron's output.
fn work_dir() -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("addon-test");
    std::fs::create_dir_all(&dir).expect("create addon-test dir");
    dir
}

/// Copy the addon to a `.node` file Node's `require` accepts.
fn stage_addon(dir: &Path, dylib: &Path) -> PathBuf {
    let node = dir.join("texture_bridge.node");
    std::fs::copy(dylib, &node).expect("copy the addon");
    node
}

/// Run Electron with its output in files (a full pipe would block it), and
/// kill it if it outlives `TIMEOUT`. Returns the status, stdout and stderr.
fn run_bounded(dir: &Path, mut command: Command) -> (ExitStatus, String, String) {
    let stdout_path = dir.join("electron.stdout");
    let stderr_path = dir.join("electron.stderr");
    let mut child = command
        .stdout(File::create(&stdout_path).expect("create stdout file"))
        .stderr(File::create(&stderr_path).expect("create stderr file"))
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
    let status = child.wait().expect("wait for Electron");
    let read = |path: &Path| std::fs::read_to_string(path).unwrap_or_default();
    (status, read(&stdout_path), read(&stderr_path))
}

#[test]
fn napi_wiring_behaves_in_electron() {
    let dir = work_dir();
    let addon = stage_addon(&dir, &build_addon());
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
    let (status, stdout, stderr) = run_bounded(&dir, command);
    println!("{stdout}");
    assert!(
        status.success(),
        "addon checks failed ({status:?}):\n{stdout}\n{stderr}"
    );
}
