fn main() {
    napi_build::setup();

    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let workspace_root = std::path::Path::new(&manifest_dir)
        .parent()
        .unwrap() // packages/
        .parent()
        .unwrap(); // root

    // `_vendor_dir` is only consumed on mac/win; silence unused warning on others.
    let _vendor_dir = workspace_root.join("vendor");

    #[cfg(target_os = "windows")]
    build_windows(&_vendor_dir);

    #[cfg(target_os = "macos")]
    build_macos(&_vendor_dir);
}

#[cfg(target_os = "windows")]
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

    println!("cargo:rustc-link-lib=d3d11");
    println!("cargo:rustc-link-lib=dxgi");
    println!("cargo:rustc-link-lib=user32");
    println!("cargo:rustc-link-lib=gdi32");
    println!("cargo:rustc-link-lib=shell32");
    println!("cargo:rustc-link-lib=ole32");
    println!("cargo:rustc-link-lib=comdlg32");
    println!("cargo:rustc-link-lib=comctl32");
    println!("cargo:rustc-link-lib=shlwapi");
    // timeBeginPeriod/timeEndPeriod for the push worker's 1 ms idle wait.
    // SpoutFrameCount.h also requests it via #pragma comment; be explicit.
    println!("cargo:rustc-link-lib=winmm");
}

#[cfg(target_os = "macos")]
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
    println!("cargo:rustc-link-lib=framework=Syphon");
    println!("cargo:rustc-link-lib=framework=Metal");
    println!("cargo:rustc-link-lib=framework=IOSurface");
    println!("cargo:rustc-link-lib=framework=Cocoa");
    println!("cargo:rustc-link-lib=framework=QuartzCore");

    // Syphon.framework の検索パス
    println!("cargo:rustc-link-search=framework={vendor_str}");

    // rpath を設定（ランタイムでフレームワークを見つけられるように）
    // @loader_path: npm パッケージ内（.node と同じディレクトリに Syphon.framework）
    // @loader_path/../../vendor: 開発時（packages/native/ や target/debug/* → ../../vendor/）
    // @executable_path/../Frameworks: Electron アプリバンドル用
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@loader_path");
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@loader_path/../../vendor");
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@executable_path/../Frameworks");

    // `cargo run` のバイナリは target/debug/、`cargo test` の libtest バイナリは
    // target/debug/deps/ に置かれる。両方から workspace の vendor/ を辿れるようにする。
    // CARGO_BUILD_TARGET 指定時は target/<triple>/debug/deps/ と1段深くなるため
    // 4段上のパスも追加する。
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../../vendor");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../../../vendor");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../../../../vendor");
    // Cargo 1.100 から build-dir の新しい配置が既定になり、lib の unittest
    // バイナリは target/debug/build/<pkg>/<hash>/out/ に置かれる（6段上が
    // workspace root、CARGO_BUILD_TARGET 指定時は7段上）。
    // `rustc-link-arg-tests` は lib の unittest に効かず（cargo#10937）、
    // `rustc-link-arg` は cdylib にも入るため、絶対パスではなく相対パスで足す。
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../../../../../../vendor");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../../../../../../../vendor");
}
