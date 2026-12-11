//! Pixel format names Electron's `sharedTexture.importSharedTexture` accepts.

/// Map a raw `DXGI_FORMAT` value to an Electron-compatible pixel format string.
///
/// Currently supports the formats Chromium/Electron accepts in
/// `SharedTextureImportTextureInfo.pixelFormat`. Returns `Err` for unknown
/// formats so the caller can surface a useful error rather than silently
/// lying about the texture layout.
pub fn dxgi_format_to_pixel_format(format: u32) -> std::result::Result<&'static str, String> {
    // DXGI_FORMAT values:
    //   87 = DXGI_FORMAT_B8G8R8A8_UNORM
    //   28 = DXGI_FORMAT_R8G8B8A8_UNORM
    //   10 = DXGI_FORMAT_R16G16B16A16_FLOAT
    match format {
        87 => Ok("bgra"),
        28 => Ok("rgba"),
        10 => Ok("rgbaf16"),
        other => Err(format!(
            "Unsupported DXGI_FORMAT for shared texture: {other}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dxgi_format_bgra_maps_to_bgra_string() {
        assert_eq!(dxgi_format_to_pixel_format(87).unwrap(), "bgra");
    }

    #[test]
    fn dxgi_format_rgba_maps_to_rgba_string() {
        assert_eq!(dxgi_format_to_pixel_format(28).unwrap(), "rgba");
    }

    #[test]
    fn dxgi_format_rgba16f_maps_to_rgbaf16_string() {
        assert_eq!(dxgi_format_to_pixel_format(10).unwrap(), "rgbaf16");
    }

    #[test]
    fn dxgi_format_unknown_returns_error() {
        assert!(dxgi_format_to_pixel_format(0).is_err());
        assert!(dxgi_format_to_pixel_format(999).is_err());
    }
}
