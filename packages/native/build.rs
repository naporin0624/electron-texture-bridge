fn main() {
    napi_build::setup();

    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let workspace_root = std::path::Path::new(&manifest_dir)
        .parent()
        .unwrap() // packages/
        .parent()
        .unwrap(); // root

    let vendor_dir = workspace_root.join("vendor");

    // A build script runs on the host, so `#[cfg(target_os = ...)]` here would
    // describe the host, not the target being built. Cargo exposes the target
    // as `CARGO_CFG_TARGET_OS`; branch on it so a cross build (for example
    // `cargo check --target x86_64-pc-windows-msvc` from macOS) picks the
    // target's bridge and link args (#308).
    //
    // `ETB_SKIP_NATIVE_BRIDGE` (any non-empty value) skips the bridge build and
    // its link args. CI's rust-version job sets it to `cargo check` the
    // macOS / Windows targets from Linux, where neither SDK nor a target C++
    // toolchain exists; `cargo check` never links, so nothing else is needed.
    println!("cargo:rerun-if-env-changed=ETB_SKIP_NATIVE_BRIDGE");
    if std::env::var_os("ETB_SKIP_NATIVE_BRIDGE").is_some_and(|v| !v.is_empty()) {
        return;
    }
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("windows") => build_windows(&vendor_dir),
        Ok("macos") => build_macos(&vendor_dir),
        _ => {}
    }
}

fn build_windows(vendor_dir: &std::path::Path) {
    // C++ ソースの変更を検知してリビルドする
    println!("cargo:rerun-if-changed=cpp/win/spout_bridge.cpp");

    // vendor/Spout2/ に SPOUTSDK の構造を保持して配置:
    //   Spout2/SpoutDirectX/SpoutDX/ — SpoutDX.cpp, SpoutDX.h
    //   Spout2/SpoutGL/              — SpoutDirectX.cpp, SpoutCommon.h, etc.
    // SpoutDX.h が ../../SpoutGL/ を相対参照するため構造の維持が必須
    let spout2_dir = vendor_dir.join("Spout2");
    let spout_dx_dir = spout2_dir.join("SpoutDirectX").join("SpoutDX");
    let spout_gl_dir = spout2_dir.join("SpoutGL");

    cc::Build::new()
        .cpp(true)
        .file("cpp/win/spout_bridge.cpp")
        .file(spout_dx_dir.join("SpoutDX.cpp"))
        .file(spout_gl_dir.join("SpoutDirectX.cpp"))
        .file(spout_gl_dir.join("SpoutSenderNames.cpp"))
        .file(spout_gl_dir.join("SpoutFrameCount.cpp"))
        .file(spout_gl_dir.join("SpoutUtils.cpp"))
        .file(spout_gl_dir.join("SpoutCopy.cpp"))
        .file(spout_gl_dir.join("SpoutSharedMemory.cpp"))
        .include(&spout_dx_dir)
        .include(&spout_gl_dir)
        .include("cpp/win")
        .flag("/EHsc")
        .flag("/std:c++17")
        .compile("spout_bridge");

    let system_libs = [
        "d3d11", "dxgi", "user32", "gdi32", "shell32", "ole32", "comdlg32", "comctl32", "shlwapi",
        // timeBeginPeriod/timeEndPeriod for the push worker's 1 ms idle wait.
        // SpoutFrameCount.h also requests it via #pragma comment; be explicit.
        "winmm",
    ];
    for lib in system_libs {
        println!("cargo:rustc-link-lib={lib}");
    }

    // SpoutUtils.h imports TaskDialogIndirect / LoadIconMetric from comctl32 v6
    // (by ordinal) and requests Common-Controls v6 with a
    // `#pragma comment(linker, "/manifestdependency:...")`. Without an
    // embedded manifest that request only lands in a side-by-side
    // `.dll.manifest`, which the loader ignores for a DLL, so a host whose own
    // manifest lacks Common-Controls v6 (plain node.exe; Electron has it)
    // binds comctl32 v5 and fails with "The operating system cannot run %1."
    // (#306). Embedding puts the manifest at resource ID 2, which the loader
    // activates before resolving the addon's static imports.
    println!("cargo:rustc-cdylib-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-cdylib-link-arg=/MANIFESTUAC:NO");

    let bench_libs = std::iter::once("spout_bridge").chain(system_libs);
    link_benches(
        &bench_libs
            .map(|lib| format!("{lib}.lib"))
            .collect::<Vec<_>>(),
    );
}

fn build_macos(vendor_dir: &std::path::Path) {
    let vendor_str = vendor_dir.to_str().unwrap();

    // C++ ソースの変更を検知してリビルドする
    println!("cargo:rerun-if-changed=cpp/mac/syphon_bridge.mm");
    println!("cargo:rerun-if-changed=cpp/mac/syphon_bridge.h");

    // Syphon Metal の ObjC++ ブリッジをビルド
    cc::Build::new()
        .file("cpp/mac/syphon_bridge.mm")
        .include("cpp/mac")
        .flag("-ObjC++")
        .flag("-std=c++17")
        .flag("-fobjc-arc")
        // Syphon.framework の場所
        .flag("-F")
        .flag(vendor_str)
        .compile("syphon_bridge");

    // C++ runtime (required for test binaries linking ObjC++ code)
    println!("cargo:rustc-link-lib=c++");

    // フレームワークリンク
    let frameworks = ["Syphon", "Metal", "IOSurface", "Cocoa", "QuartzCore"];
    for framework in frameworks {
        println!("cargo:rustc-link-lib=framework={framework}");
    }

    // Syphon.framework の検索パス
    println!("cargo:rustc-link-search=framework={vendor_str}");

    // rpath を設定（ランタイムでフレームワークを見つけられるように）
    // @loader_path: npm パッケージ内（.node と同じディレクトリに Syphon.framework）
    // @loader_path/../../vendor: 開発時（packages/native/ や target/debug/* → ../../vendor/）
    // @executable_path/../Frameworks: Electron アプリバンドル用
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@loader_path");
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@loader_path/../../vendor");
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@executable_path/../Frameworks");

    // テストと bench の実行ファイルには rpath を足さない。置き場所は cargo の build-dir の
    // 配置で変わり（1.100 から target/<profile>/build/<pkg>/<hash>/out/）、`rustc-link-arg` で
    // 足すと配布する .node にも入ってしまう。代わりに root の .cargo/config.toml の [env] が
    // DYLD_FALLBACK_FRAMEWORK_PATH を vendor/ に向け、cargo が起動するテスト・bench は配置に
    // 関係なく Syphon.framework を見つける。pre-push が bench を直接起動するときは
    // scripts/bench/native-bench.mts が同じ変数を渡す。

    let mut bench_args = vec!["-lsyphon_bridge".to_string(), "-lc++".to_string()];
    for framework in frameworks {
        bench_args.extend(["-framework".to_string(), framework.to_string()]);
    }
    link_benches(&bench_args);
}

/// `rustc-link-lib` reaches only the library target, and the library is a
/// cdylib that benches/ cannot link (adding `rlib` turns off LTO for the
/// published addon). The benches include the sources they measure with
/// `#[path]` instead, so they get the same native libraries as link args.
fn link_benches(args: &[String]) {
    for arg in args {
        println!("cargo:rustc-link-arg-benches={arg}");
    }
}
