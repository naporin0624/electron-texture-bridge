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

/// A B8G8R8A8 texture with a mip chain, shared through a legacy (non-NT)
/// DXGI share handle the way a sender sharing its own texture does. Level 0
/// holds the given pixels; the other levels are filled with 0x11. Keeps the
/// device and texture alive until dropped (the legacy handle is not owned).
#[allow(dead_code)] // unused by benches/, which include this module too
pub struct LegacySharedMipTexture {
    handle: windows::Win32::Foundation::HANDLE,
    _texture: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    _context: windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    _device: windows::Win32::Graphics::Direct3D11::ID3D11Device,
}

#[allow(dead_code)]
impl LegacySharedMipTexture {
    /// `pixels` is `width x height` tightly packed B, G, R, A bytes.
    pub fn bgra(pixels: &[u8], width: u32, height: u32, mip_levels: u32) -> Self {
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::{
            D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
        };
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_RESOURCE_MISC_SHARED, D3D11_SDK_VERSION,
            D3D11_SUBRESOURCE_DATA, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{
            DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
        };
        use windows::Win32::Graphics::Dxgi::IDXGIResource;

        assert_eq!(pixels.len(), (width * height * 4) as usize);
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
            MipLevels: mip_levels,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: D3D11_RESOURCE_MISC_SHARED.0 as u32,
        };
        // Initial data must cover every mip level.
        let levels: Vec<(Vec<u8>, u32)> = (0..mip_levels)
            .map(|level| {
                let w = (width >> level).max(1);
                let h = (height >> level).max(1);
                let data = if level == 0 {
                    pixels.to_vec()
                } else {
                    vec![0x11; (w * h * 4) as usize]
                };
                (data, w * 4)
            })
            .collect();
        let initial: Vec<D3D11_SUBRESOURCE_DATA> = levels
            .iter()
            .map(|(data, pitch)| D3D11_SUBRESOURCE_DATA {
                pSysMem: data.as_ptr().cast(),
                SysMemPitch: *pitch,
                SysMemSlicePitch: 0,
            })
            .collect();
        let mut texture = None;
        unsafe { device.CreateTexture2D(&desc, Some(initial.as_ptr()), Some(&mut texture)) }
            .unwrap_or_else(|e| panic!("CreateTexture2D for the mipmapped texture failed: {e}"));
        let texture = texture.expect("CreateTexture2D returned no texture");
        unsafe { context.Flush() };

        let handle = unsafe {
            texture
                .cast::<IDXGIResource>()
                .and_then(|resource| resource.GetSharedHandle())
        }
        .unwrap_or_else(|e| panic!("GetSharedHandle for the mipmapped texture failed: {e}"));

        Self {
            handle,
            _texture: texture,
            _context: context,
            _device: device,
        }
    }

    pub fn legacy_handle(&self) -> u64 {
        self.handle.0 as u64
    }
}

/// A multisampled texture shared through a legacy (non-NT) DXGI share
/// handle, the way a sender sharing its own render target does, cleared to
/// one colour. Initial data cannot be given for a multisampled texture, so
/// it is filled with ClearRenderTargetView: `color` is linear RGBA, which an
/// sRGB render target encodes on write (0.0 and 1.0 stay 0x00 and 0xff).
/// Keeps the device and texture alive until dropped.
#[allow(dead_code)] // unused by benches/, which include this module too
pub struct LegacySharedMsaaTexture {
    handle: windows::Win32::Foundation::HANDLE,
    _texture: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    _context: windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    _device: windows::Win32::Graphics::Direct3D11::ID3D11Device,
}

#[allow(dead_code)]
impl LegacySharedMsaaTexture {
    /// Err when this device cannot create or share a texture of `format`
    /// with `samples` samples, so the caller can say why it skipped.
    pub fn cleared(
        width: u32,
        height: u32,
        format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT,
        samples: u32,
        color: [f32; 4],
    ) -> Result<Self, String> {
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::{
            D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
        };
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_RESOURCE_MISC_SHARED, D3D11_SDK_VERSION,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC;
        use windows::Win32::Graphics::Dxgi::IDXGIResource;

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
        .map_err(|e| format!("D3D11CreateDevice for the test texture failed: {e}"))?;
        let device = device.ok_or("D3D11CreateDevice returned no device")?;
        let context = context.ok_or("D3D11CreateDevice returned no immediate context")?;

        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: samples,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: D3D11_RESOURCE_MISC_SHARED.0 as u32,
        };
        let mut texture = None;
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }
            .map_err(|e| format!("CreateTexture2D for the multisampled texture failed: {e}"))?;
        let texture = texture.ok_or("CreateTexture2D returned no texture")?;

        let mut view = None;
        unsafe { device.CreateRenderTargetView(&texture, None, Some(&mut view)) }.map_err(|e| {
            format!("CreateRenderTargetView for the multisampled texture failed: {e}")
        })?;
        let view = view.ok_or("CreateRenderTargetView returned no view")?;
        unsafe {
            context.ClearRenderTargetView(&view, &color);
            context.Flush();
        }

        let handle = unsafe {
            texture
                .cast::<IDXGIResource>()
                .and_then(|resource| resource.GetSharedHandle())
        }
        .map_err(|e| format!("GetSharedHandle for the multisampled texture failed: {e}"))?;

        Ok(Self {
            handle,
            _texture: texture,
            _context: context,
            _device: device,
        })
    }

    pub fn legacy_handle(&self) -> u64 {
        self.handle.0 as u64
    }
}

impl Drop for SharedSourceTexture {
    fn drop(&mut self) {
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(self.handle) };
    }
}
