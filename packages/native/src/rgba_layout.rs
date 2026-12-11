//! Validation of a caller-supplied RGBA buffer before it crosses the FFI.

/// Returns the row stride to hand to the native bridge, or an error when the
/// buffer cannot hold `height` rows of `width` RGBA pixels at that stride.
pub fn checked_rgba_stride(
    data_len: usize,
    width: u32,
    height: u32,
    bytes_per_row: Option<u32>,
) -> Result<u32, String> {
    if width == 0 || height == 0 {
        return Err(format!(
            "invalid size {width}x{height}: width and height must be > 0"
        ));
    }
    let row_bytes = width
        .checked_mul(4)
        .ok_or_else(|| format!("width {width} is too large"))?;
    let stride = bytes_per_row.unwrap_or(row_bytes);
    if stride < row_bytes {
        return Err(format!(
            "bytesPerRow {stride} is smaller than width * 4 ({row_bytes})"
        ));
    }
    let required = required_len(stride, height, row_bytes)
        .ok_or_else(|| format!("{width}x{height} at bytesPerRow {stride} is too large"))?;
    surface_alloc_len(stride, height)
        .ok_or_else(|| format!("{width}x{height} at bytesPerRow {stride} is too large"))?;
    if data_len < required {
        return Err(format!(
            "buffer is {data_len} bytes but {width}x{height} at bytesPerRow {stride} needs {required}"
        ));
    }
    Ok(stride)
}

/// Bytes of the IOSurface the bridge allocates: `stride * height`, or `None` on overflow.
/// Computed without u32 wrap-around, matching the `size_t` math in `syphon_bridge.mm`.
pub fn surface_alloc_len(stride: u32, height: u32) -> Option<usize> {
    usize::try_from(stride)
        .ok()?
        .checked_mul(usize::try_from(height).ok()?)
}

/// Bytes the bridge reads: `stride * (height - 1) + row_bytes`, or `None` on overflow.
fn required_len(stride: u32, height: u32, row_bytes: u32) -> Option<usize> {
    usize::try_from(stride)
        .ok()?
        .checked_mul(usize::try_from(height - 1).ok()?)?
        .checked_add(usize::try_from(row_bytes).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_size_buffer_uses_the_default_stride() {
        assert_eq!(checked_rgba_stride(4 * 3 * 2, 3, 2, None), Ok(12));
    }

    #[test]
    fn larger_buffer_is_accepted() {
        assert_eq!(checked_rgba_stride(1000, 3, 2, None), Ok(12));
    }

    #[test]
    fn undersized_buffer_is_rejected() {
        assert!(checked_rgba_stride(16, 1920, 1080, None).is_err());
        assert!(checked_rgba_stride(4 * 3 * 2 - 1, 3, 2, None).is_err());
    }

    #[test]
    fn custom_stride_needs_only_width_bytes_in_the_last_row() {
        // 2 rows, stride 16, width 3 -> 16 + 12 = 28 bytes
        assert_eq!(checked_rgba_stride(28, 3, 2, Some(16)), Ok(16));
        assert!(checked_rgba_stride(27, 3, 2, Some(16)).is_err());
    }

    #[test]
    fn stride_smaller_than_a_row_is_rejected() {
        assert!(checked_rgba_stride(1000, 3, 2, Some(11)).is_err());
    }

    #[test]
    fn zero_dimensions_are_rejected() {
        assert!(checked_rgba_stride(1000, 0, 2, None).is_err());
        assert!(checked_rgba_stride(1000, 3, 0, None).is_err());
    }

    #[test]
    fn width_whose_row_bytes_overflow_u32_is_rejected() {
        assert!(checked_rgba_stride(usize::MAX, u32::MAX / 4 + 1, 1, None).is_err());
    }

    #[test]
    fn huge_dimensions_do_not_wrap_into_a_small_requirement() {
        assert!(checked_rgba_stride(64, u32::MAX / 4, u32::MAX, None).is_err());
    }

    #[test]
    fn surface_alloc_len_is_the_full_stride_times_height() {
        assert_eq!(surface_alloc_len(16, 3), Some(48));
    }

    #[test]
    fn surface_alloc_len_does_not_wrap_at_u32() {
        // In u32 math 0x8000_0000 * 2 wraps to 0.
        assert_eq!(
            surface_alloc_len(0x8000_0000, 2),
            usize::try_from(0x1_0000_0000_u64).ok()
        );
    }
}
