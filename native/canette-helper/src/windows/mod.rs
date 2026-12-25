use std::sync::Arc;

use canette_helper::protocol::{MediaAction, MediaSessionInfo, ProbeResult};
use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::MediaBackend;

pub mod gsmtc;
pub mod input;
pub mod wasapi;

/// RAII guard for per-thread COM MTA initialization.
/// Calls `CoUninitialize` only when this guard actually incremented the init refcount.
pub(crate) struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    pub(crate) fn init_mta() -> Result<Self, String> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(Self {
                should_uninit: false,
            })
        } else {
            Err(format!("CoInitializeEx failed: 0x{:08x}", hr.0 as u32))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

pub struct WindowsBackend {
    // Field order matters: release COM/WinRT controllers before `_com` calls CoUninitialize.
    wasapi: Arc<wasapi::WasapiController>,
    gsmtc: gsmtc::GsmtcController,
    _com: ComGuard,
}

impl WindowsBackend {
    pub fn new() -> Result<Self, String> {
        let com = ComGuard::init_mta()?;
        let wasapi = Arc::new(wasapi::WasapiController::new());
        let gsmtc = gsmtc::GsmtcController::new();
        Ok(Self {
            wasapi,
            gsmtc,
            _com: com,
        })
    }
}

impl MediaBackend for WindowsBackend {
    fn platform(&self) -> &'static str {
        "windows"
    }

    fn get_sessions(&self) -> Result<Vec<MediaSessionInfo>, String> {
        let volumes = self.wasapi.get_volume_map();
        let wasapi = &self.wasapi;
        self.gsmtc.get_sessions(
            |process_name| {
                let key = process_name.to_lowercase();
                volumes.get(&key).copied().unwrap_or(1.0)
            },
            |process_name| wasapi.is_ducked(process_name),
        )
    }

    fn get_probe(&self) -> Result<ProbeResult, String> {
        Ok(ProbeResult {
            is_mouse_down: input::is_left_mouse_down(),
            resolve_audio_peak: self.wasapi.get_resolve_audio_peak(),
        })
    }

    fn duck_app(&self, process_name: &str, factor: f32, fade_ms: u32) -> Result<bool, String> {
        self.wasapi.duck_app(process_name, factor, fade_ms)
    }

    fn restore_app(&self, process_name: &str, fade_ms: u32) -> Result<bool, String> {
        self.wasapi.restore_app(process_name, fade_ms)
    }

    fn restore_all(&self, fade_ms: u32) -> Result<bool, String> {
        self.wasapi.restore_all(fade_ms)
    }

    fn media_control(&self, session_id: &str, action: MediaAction) -> Result<bool, String> {
        self.gsmtc.media_control(session_id, action)
    }
}
