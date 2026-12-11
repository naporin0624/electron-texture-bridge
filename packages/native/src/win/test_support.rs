//! Fixtures shared by the unit tests and `benches/` (cargo builds benches
//! with `--cfg test`, and they include this module through `#[path]`).

use crate::types::RawTextureHandle;

/// A texture shared through an NT handle, standing in for Electron's
/// paint texture (B8G8R8A8) or for a sender in some other format. Keeps
/// the device, texture and handle alive until dropped.
pub struct SharedSourceTexture {
    handle: windows::Win32::Foundation::HANDLE,
    _texture: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    _context: windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    _device: windows::Win32::Graphics::Direct3D11::ID3D11Device,
}

impl SharedSourceTexture {
    /// `pixels` is `width x height` tightly packed B, G, R, A bytes.
    pub fn bgra(pixels: &[u8], width: u32, height: u32) -> Self {
        Self::with_format(
            pixels,
            width,
            height,
            windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
            4,
        )
    }

    /// `pixels` is `width x height` tightly packed texels of
    /// `bytes_per_pixel` bytes each, in `format`.
    pub fn with_format(
        pixels: &[u8],
        width: u32,
        height: u32,
        format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT,
        bytes_per_pixel: u32,
    ) -> Self {
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::{
            D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
        };
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_RESOURCE_MISC_SHARED,
            D3D11_RESOURCE_MISC_SHARED_NTHANDLE, D3D11_SDK_VERSION, D3D11_SUBRESOURCE_DATA,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC;
        use windows::Win32::Graphics::Dxgi::{
            IDXGIResource1, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE,
        };

        assert_eq!(pixels.len(), (width * height * bytes_per_pixel) as usize);
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        }
        .unwrap_or_else(|e| panic!("D3D11CreateDevice for the test texture failed: {e}"));
        let device = device.expect("D3D11CreateDevice returned no device");
        let context = context.expect("D3D11CreateDevice returned no immediate context");

        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: (D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 | D3D11_RESOURCE_MISC_SHARED.0)
                as u32,
        };
        let initial = D3D11_SUBRESOURCE_DATA {
            pSysMem: pixels.as_ptr().cast(),
            SysMemPitch: width * bytes_per_pixel,
            SysMemSlicePitch: 0,
        };
        let mut texture = None;
        unsafe { device.CreateTexture2D(&desc, Some(&initial), Some(&mut texture)) }
            .unwrap_or_else(|e| panic!("CreateTexture2D for the test texture failed: {e}"));
        let texture = texture.expect("CreateTexture2D returned no texture");
        // The Spout sender reads this texture on its own device; make sure
        // the initial-data upload has been submitted before it does.
        unsafe { context.Flush() };

        let handle = unsafe {
            texture.cast::<IDXGIResource1>().and_then(|resource| {
                resource.CreateSharedHandle(
                    None,
                    DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                    windows::core::PCWSTR::null(),
                )
            })
        }
        .unwrap_or_else(|e| panic!("CreateSharedHandle for the test texture failed: {e}"));

        Self {
            handle,
            _texture: texture,
            _context: context,
            _device: device,
        }
    }

    pub fn raw_handle(&self) -> RawTextureHandle {
        self.handle.0 as RawTextureHandle
    }
}

impl Drop for SharedSourceTexture {
    fn drop(&mut self) {
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(self.handle) };
    }
}
