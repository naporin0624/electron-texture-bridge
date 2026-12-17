use std::os::raw::c_char;

pub type SpoutBridgeHandle = *mut std::ffi::c_void;

extern "C" {
    pub fn spout_bridge_create(name: *const c_char, width: u32, height: u32) -> SpoutBridgeHandle;
    pub fn spout_bridge_destroy(handle: SpoutBridgeHandle);
    pub fn spout_bridge_send(handle: SpoutBridgeHandle, shared_handle: i64) -> i32;
    #[allow(dead_code)]
    pub fn spout_bridge_resize(handle: SpoutBridgeHandle, width: u32, height: u32) -> i32;

    // ---- Sender preview tap ----
    pub fn spout_bridge_set_preview(
        handle: SpoutBridgeHandle,
        max_width: u32,
        max_height: u32,
        cb: Option<SpoutPreviewCallback>,
        ctx: *mut std::ffi::c_void,
    ) -> i32;
    /// Deliver finished preview readbacks without sending (Map DO_NOT_WAIT;
    /// never waits on the GPU). 1 = a readback is still pending, 0 = none
    /// (or the tap is off), -1 = null handle.
    pub fn spout_bridge_poll_preview(handle: SpoutBridgeHandle) -> i32;
    #[allow(dead_code)]
    pub fn spout_preview_fit_size(
        src_w: u32,
        src_h: u32,
        max_w: u32,
        max_h: u32,
        out_w: *mut u32,
        out_h: *mut u32,
    );
    #[allow(dead_code)]
    pub fn spout_preview_pick_mip(
        src_w: u32,
        src_h: u32,
        max_w: u32,
        max_h: u32,
        mip_levels: u32,
        out_level: *mut u32,
        out_w: *mut u32,
        out_h: *mut u32,
    );

    // ---- Receiver ----
    pub fn spout_receiver_create(sender_name: *const c_char) -> SpoutReceiverHandle;
    pub fn spout_receiver_destroy(handle: SpoutReceiverHandle);
    pub fn spout_receiver_has_new_frame(handle: SpoutReceiverHandle) -> i32;
    pub fn spout_receiver_receive_rgba(
        handle: SpoutReceiverHandle,
        out_buffer: *mut u8,
        buffer_size: u32,
        out_width: *mut u32,
        out_height: *mut u32,
    ) -> i32;
    pub fn spout_receiver_receive_shared_texture(
        handle: SpoutReceiverHandle,
        out_nt_handle: *mut *mut std::ffi::c_void,
        out_width: *mut u32,
        out_height: *mut u32,
        out_format: *mut u32,
    ) -> i32;
    pub fn spout_receiver_is_connected(handle: SpoutReceiverHandle) -> i32;
    pub fn spout_receiver_get_width(handle: SpoutReceiverHandle) -> u32;
    pub fn spout_receiver_get_height(handle: SpoutReceiverHandle) -> u32;
    pub fn spout_receiver_set_frame_callback(
        handle: SpoutReceiverHandle,
        cb: Option<SpoutFrameCallback>,
        ctx: *mut std::ffi::c_void,
    );
    /// Pure ring-slot picker (used by the C++ push path + Rust tests).
    #[allow(dead_code)]
    pub fn spout_ring_pick_slot(held: *const u8, gpu_busy: *const u8, n: u32) -> i32;

    // ---- Discovery ----
    pub fn spout_discovery_visit_senders(
        visit: crate::sender_list::VisitSender,
        ctx: *mut std::ffi::c_void,
    );
    /// Test-only: make a sender declare a size its texture does not have.
    #[cfg(test)]
    pub fn spout_debug_override_declared_size(
        sender_name: *const c_char,
        width: u32,
        height: u32,
    ) -> i32;
    /// Test-only: the copy format the receiver picks for a texture of format
    /// `real` whose sender declares `declared`.
    #[cfg(test)]
    pub fn spout_debug_copy_format(real: u32, declared: u32) -> u32;
    /// Test-only: publish a legacy DXGI share handle as a Spout sender.
    /// Returns null on failure; pass the result to
    /// `spout_debug_unpublish_sender`.
    #[cfg(test)]
    pub fn spout_debug_publish_sender(
        sender_name: *const c_char,
        width: u32,
        height: u32,
        share_handle: u64,
        format: u32,
    ) -> *mut std::ffi::c_void;
    /// Test-only (#331): never-reused id of a live receiver (0 for null), and
    /// whether the receiver with that id has not been destroyed (1 / 0).
    #[cfg(test)]
    pub fn spout_debug_receiver_id(handle: SpoutReceiverHandle) -> u64;
    #[cfg(test)]
    pub fn spout_debug_receiver_id_is_live(id: u64) -> i32;
    /// Test-only (#332): hold (1) / release (0) pending preview readbacks in
    /// `spout_bridge_poll_preview`. -1 for a null handle.
    #[cfg(test)]
    pub fn spout_debug_hold_preview(handle: SpoutBridgeHandle, hold: i32) -> i32;
    #[cfg(test)]
    pub fn spout_debug_unpublish_sender(
        publication: *mut std::ffi::c_void,
        sender_name: *const c_char,
    );

    // ---- Shared-handle lifecycle ----
    pub fn native_close_shared_handle(raw_handle: usize) -> i32;
}

pub type SpoutReceiverHandle = *mut std::ffi::c_void;

/// Push-path frame callback. Invoked on the receiver's push worker thread.
/// With `status == 0`, it carries a freshly duplicated NT HANDLE owned by the
/// callee, once the staging copy into a ring slot has completed on the GPU;
/// `dxgi_format` is the raw `DXGI_FORMAT` of the staged texture. Any other
/// `status` is a dropped frame (`PushRejection` discriminant) with a null
/// handle and zero dimensions.
pub type SpoutFrameCallback = unsafe extern "C" fn(
    ctx: *mut std::ffi::c_void,
    nt_handle: *mut std::ffi::c_void,
    width: u32,
    height: u32,
    dxgi_format: u32,
    status: i32,
);

/// Sender preview callback. Invoked synchronously inside `spout_bridge_send` /
/// `spout_bridge_poll_preview` (JS thread) with `width * height * 4` tightly
/// packed, upright RGBA bytes that are only valid for the duration of the call.
pub type SpoutPreviewCallback =
    unsafe extern "C" fn(ctx: *mut std::ffi::c_void, rgba: *const u8, width: u32, height: u32);
