//! Decoding and validating values that cross the JS boundary, kept out of the
//! `#[napi]` surface in lib.rs so `cargo test` can check them on any OS.

/// The texture sharing protocol this build talks to: `"syphon-metal"` on
/// macOS, `"spout"` on Windows, `"unsupported"` elsewhere.
pub fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        return "syphon-metal";
    }
    if cfg!(target_os = "windows") {
        return "spout";
    }
    "unsupported"
}

/// `TextureSender.setPreview` bounds: both must be positive.
pub fn check_preview_bounds(max_width: u32, max_height: u32) -> Result<(), &'static str> {
    if max_width == 0 || max_height == 0 {
        return Err("setPreview: maxWidth and maxHeight must be positive");
    }
    Ok(())
}

/// The IOSurfaceRef pointer in the first 8 bytes (little-endian) of a
/// `sendSurface` buffer. Longer buffers are accepted; the rest is ignored.
pub fn decode_surface_pointer(bytes: &[u8]) -> Result<u64, &'static str> {
    let Some(pointer) = bytes.first_chunk::<8>() else {
        return Err("Surface buffer too small");
    };
    Ok(u64::from_le_bytes(*pointer))
}

/// The handle in an 8-byte little-endian `closeNativeHandle` buffer.
pub fn decode_native_handle(bytes: &[u8]) -> Result<u64, String> {
    let handle: [u8; 8] = bytes.try_into().map_err(|_| {
        format!(
            "close_native_handle: expected 8-byte buffer, got {}",
            bytes.len()
        )
    })?;
    Ok(u64::from_le_bytes(handle))
}

/// The 8-byte little-endian `handle` of a `SharedTextureFrame`.
pub fn encode_native_handle(handle: u64) -> Vec<u8> {
    handle.to_le_bytes().to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn platform_name_is_syphon_metal_on_macos() {
        assert_eq!(platform_name(), "syphon-metal");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn platform_name_is_spout_on_windows() {
        assert_eq!(platform_name(), "spout");
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    #[test]
    fn platform_name_is_unsupported_elsewhere() {
        assert_eq!(platform_name(), "unsupported");
    }

    #[test]
    fn positive_preview_bounds_are_accepted() {
        assert_eq!(check_preview_bounds(1, 1), Ok(()));
        assert_eq!(check_preview_bounds(384, 216), Ok(()));
    }

    #[test]
    fn a_zero_preview_bound_is_rejected() {
        let error = Err("setPreview: maxWidth and maxHeight must be positive");
        assert_eq!(check_preview_bounds(0, 216), error);
        assert_eq!(check_preview_bounds(384, 0), error);
        assert_eq!(check_preview_bounds(0, 0), error);
    }

    #[test]
    fn surface_pointer_reads_the_first_eight_bytes_little_endian() {
        let bytes = 0x0123_4567_89ab_cdef_u64.to_le_bytes();
        assert_eq!(decode_surface_pointer(&bytes), Ok(0x0123_4567_89ab_cdef));
    }

    #[test]
    fn surface_pointer_ignores_bytes_after_the_eighth() {
        let mut bytes = 42_u64.to_le_bytes().to_vec();
        bytes.extend_from_slice(&[0xff; 4]);
        assert_eq!(decode_surface_pointer(&bytes), Ok(42));
    }

    #[test]
    fn surface_pointer_rejects_a_buffer_shorter_than_eight_bytes() {
        assert_eq!(
            decode_surface_pointer(&[0; 7]),
            Err("Surface buffer too small")
        );
        assert_eq!(decode_surface_pointer(&[]), Err("Surface buffer too small"));
    }

    #[test]
    fn native_handle_reads_an_eight_byte_buffer_little_endian() {
        let bytes = 0xfeed_beef_u64.to_le_bytes();
        assert_eq!(decode_native_handle(&bytes), Ok(0xfeed_beef));
    }

    #[test]
    fn native_handle_rejects_any_other_length() {
        assert_eq!(
            decode_native_handle(&[0; 7]),
            Err("close_native_handle: expected 8-byte buffer, got 7".to_string())
        );
        assert_eq!(
            decode_native_handle(&[0; 9]),
            Err("close_native_handle: expected 8-byte buffer, got 9".to_string())
        );
    }

    #[test]
    fn encoded_handle_round_trips_through_decode() {
        let encoded = encode_native_handle(0x0102_0304_0506_0708);
        assert_eq!(encoded, vec![8, 7, 6, 5, 4, 3, 2, 1]);
        assert_eq!(decode_native_handle(&encoded), Ok(0x0102_0304_0506_0708));
    }
}
