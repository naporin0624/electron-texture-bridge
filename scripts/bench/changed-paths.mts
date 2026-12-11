// What `cargo bench` in packages/native compiles: the crate, its C++ bridge, the vendored SDKs, the
// lock file, and the toolchain and cargo config cargo reads from the crate up to the repo root.
const NATIVE_PREFIXES = [
  "packages/native/src/",
  "packages/native/cpp/",
  "packages/native/benches/",
  "vendor/",
];

const CARGO_SETTINGS = [
  "rust-toolchain.toml",
  "rust-toolchain",
  ".cargo/config.toml",
  ".cargo/config",
];

const NATIVE_FILES = [
  "packages/native/build.rs",
  "packages/native/Cargo.toml",
  "Cargo.toml",
  "Cargo.lock",
  ...CARGO_SETTINGS,
  ...CARGO_SETTINGS.map((file) => `packages/native/${file}`),
];

const isNative = (file: string): boolean =>
  NATIVE_FILES.includes(file) || NATIVE_PREFIXES.some((prefix) => file.startsWith(prefix));

/** Whether a change (paths relative to the repo root) can change what the Rust benches measure. */
export const touchesNative = (files: readonly string[]): boolean => files.some(isNative);

// Everything a JS bench can measure lives in the workspace packages; scripts/ holds the hook itself.
const JS_PREFIXES = ["packages/", "scripts/"];

/** Which benches a change can affect. */
export type Touched = { readonly js: boolean; readonly native: boolean };

export const touchedBy = (files: readonly string[]): Touched => ({
  js: files.some((file) => JS_PREFIXES.some((prefix) => file.startsWith(prefix))),
  native: touchesNative(files),
});
