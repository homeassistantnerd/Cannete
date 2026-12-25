use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use canette_helper::classifier;
use canette_helper::fade::{compute_fade_steps, VolumeFadeTracker, DEFAULT_STEP_MS};
use windows::core::{Interface, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eMultimedia, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator,
    ISimpleAudioVolume, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};

use super::ComGuard;

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn process_exe_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let _handle_guard = OwnedHandle(handle);

    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    }
    .ok()?;

    let full_path = String::from_utf16_lossy(&buf[..len as usize]);
    let file_name = full_path.rsplit(['\\', '/']).next()?;
    if file_name.is_empty() {
        None
    } else {
        Some(file_name.to_string())
    }
}

struct SessionEntry {
    exe_lower: String,
    volume: ISimpleAudioVolume,
    meter: Option<IAudioMeterInformation>,
}

fn enumerate_render_sessions() -> Result<Vec<SessionEntry>, String> {
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|e| format!("CoCreateInstance(MMDeviceEnumerator) failed: {e}"))?;

    let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) }
        .map_err(|e| format!("GetDefaultAudioEndpoint failed: {e}"))?;

    let manager: IAudioSessionManager2 = unsafe { device.Activate(CLSCTX_ALL, None) }
        .map_err(|e| format!("Activate(IAudioSessionManager2) failed: {e}"))?;

    let session_enum = unsafe { manager.GetSessionEnumerator() }
        .map_err(|e| format!("GetSessionEnumerator failed: {e}"))?;

    let count = unsafe { session_enum.GetCount() }
        .map_err(|e| format!("GetCount failed: {e}"))?;

    let mut entries = Vec::new();
    for i in 0..count {
        let Ok(control) = (unsafe { session_enum.GetSession(i) }) else {
            continue;
        };
        let Ok(control2) = control.cast::<IAudioSessionControl2>() else {
            continue;
        };
        let Ok(pid) = (unsafe { control2.GetProcessId() }) else {
            continue;
        };
        let Some(exe_name) = process_exe_name(pid) else {
            continue;
        };
        let Ok(volume) = control.cast::<ISimpleAudioVolume>() else {
            continue;
        };
        let meter = control.cast::<IAudioMeterInformation>().ok();
        entries.push(SessionEntry {
            exe_lower: exe_name.to_lowercase(),
            volume,
            meter,
        });
    }

    Ok(entries)
}

fn apply_volume_for_process(entries: &[SessionEntry], key: &str, level: f32) -> bool {
    let clamped = level.clamp(0.0, 1.0);
    let mut applied = false;
    for entry in entries {
        if entry.exe_lower == key
            && unsafe { entry.volume.SetMasterVolume(clamped, std::ptr::null()) }.is_ok()
        {
            applied = true;
        }
    }
    applied
}

fn set_process_volume(key: &str, level: f32) -> Result<bool, String> {
    let entries = enumerate_render_sessions()?;
    Ok(apply_volume_for_process(&entries, key, level))
}

fn max_volume_for_process(entries: &[SessionEntry], key: &str) -> Option<f32> {
    let mut max_vol: Option<f32> = None;
    for entry in entries {
        if entry.exe_lower == key {
            if let Ok(vol) = unsafe { entry.volume.GetMasterVolume() } {
                let clamped = vol.clamp(0.0, 1.0);
                max_vol = Some(max_vol.map_or(clamped, |prev| prev.max(clamped)));
            }
        }
    }
    max_vol
}

fn spawn_fade_worker(
    tracker: Arc<Mutex<VolumeFadeTracker>>,
    key: String,
    steps: Vec<f32>,
    generation: u64,
    remove_when_restored: bool,
) {
    thread::spawn(move || {
        let Ok(_com) = ComGuard::init_mta() else {
            return;
        };

        let last_idx = steps.len().saturating_sub(1);
        for (idx, vol) in steps.into_iter().enumerate() {
            {
                let guard = match tracker.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if !guard.is_current_generation(&key, generation) {
                    return;
                }
            }

            if set_process_volume(&key, vol).is_err() {
                return;
            }

            {
                let mut guard = match tracker.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if !guard.set_current(&key, vol, generation) {
                    return;
                }
            }

            if idx < last_idx {
                thread::sleep(Duration::from_millis(DEFAULT_STEP_MS as u64));
            }
        }

        if remove_when_restored {
            if let Ok(mut guard) = tracker.lock() {
                guard.remove_if_restored(&key, generation);
            }
        }
    });
}

pub struct WasapiController {
    tracker: Arc<Mutex<VolumeFadeTracker>>,
}

impl Default for WasapiController {
    fn default() -> Self {
        Self::new()
    }
}

impl WasapiController {
    pub fn new() -> Self {
        Self {
            tracker: Arc::new(Mutex::new(VolumeFadeTracker::new())),
        }
    }

    pub fn is_ducked(&self, process_name: &str) -> bool {
        let key = process_name.to_lowercase();
        self.tracker
            .lock()
            .map(|guard| guard.is_ducked(&key))
            .unwrap_or(false)
    }

    pub fn get_volume_map(&self) -> HashMap<String, f32> {
        let mut map = HashMap::new();
        let Ok(entries) = enumerate_render_sessions() else {
            return map;
        };
        for entry in entries {
            if let Ok(vol) = unsafe { entry.volume.GetMasterVolume() } {
                let clamped = vol.clamp(0.0, 1.0);
                map.entry(entry.exe_lower)
                    .and_modify(|prev: &mut f32| *prev = prev.max(clamped))
                    .or_insert(clamped);
            }
        }
        map
    }

    #[allow(dead_code)]
    pub fn get_process_volume(&self, process_name: &str) -> f32 {
        let key = process_name.to_lowercase();
        let Ok(entries) = enumerate_render_sessions() else {
            return 1.0;
        };
        max_volume_for_process(&entries, &key).unwrap_or(1.0)
    }

    pub fn get_resolve_audio_peak(&self) -> f32 {
        let Ok(entries) = enumerate_render_sessions() else {
            return 0.0;
        };
        let mut max_peak = 0.0_f32;
        for entry in entries {
            if !classifier::is_resolve_process(&entry.exe_lower) {
                continue;
            }
            if let Some(meter) = entry.meter {
                if let Ok(peak) = unsafe { meter.GetPeakValue() } {
                    max_peak = max_peak.max(peak.clamp(0.0, 1.0));
                }
            }
        }
        max_peak
    }

    pub fn duck_app(&self, process_name: &str, factor: f32, fade_ms: u32) -> Result<bool, String> {
        let key = process_name.to_lowercase();
        let entries = enumerate_render_sessions()?;
        let Some(observed_vol) = max_volume_for_process(&entries, &key) else {
            return Ok(false);
        };

        let (from, target, generation) = {
            let mut guard = self
                .tracker
                .lock()
                .map_err(|e| format!("fade tracker lock error: {e}"))?;
            guard.begin_duck(&key, observed_vol, factor)
        };

        let steps = compute_fade_steps(from, target, fade_ms, DEFAULT_STEP_MS);
        if fade_ms == 0 || steps.len() <= 1 {
            let applied = apply_volume_for_process(&entries, &key, target);
            if let Ok(mut guard) = self.tracker.lock() {
                let _ = guard.set_current(&key, target, generation);
            }
            return Ok(applied);
        }

        spawn_fade_worker(Arc::clone(&self.tracker), key, steps, generation, false);
        Ok(true)
    }

    pub fn restore_app(&self, process_name: &str, fade_ms: u32) -> Result<bool, String> {
        let key = process_name.to_lowercase();
        let entries = enumerate_render_sessions()?;

        let Some((from, baseline, generation)) = ({
            let mut guard = self
                .tracker
                .lock()
                .map_err(|e| format!("fade tracker lock error: {e}"))?;
            guard.begin_restore(&key)
        }) else {
            return Ok(false);
        };

        let has_matching = entries.iter().any(|entry| entry.exe_lower == key);
        if !has_matching {
            if let Ok(mut guard) = self.tracker.lock() {
                guard.remove_if_restored(&key, generation);
            }
            return Ok(false);
        }

        let steps = compute_fade_steps(from, baseline, fade_ms, DEFAULT_STEP_MS);
        if fade_ms == 0 || steps.len() <= 1 {
            let applied = apply_volume_for_process(&entries, &key, baseline);
            if let Ok(mut guard) = self.tracker.lock() {
                let _ = guard.set_current(&key, baseline, generation);
                guard.remove_if_restored(&key, generation);
            }
            return Ok(applied);
        }

        spawn_fade_worker(Arc::clone(&self.tracker), key, steps, generation, true);
        Ok(true)
    }

    pub fn restore_all(&self, fade_ms: u32) -> Result<bool, String> {
        let ducked = {
            let guard = self
                .tracker
                .lock()
                .map_err(|e| format!("fade tracker lock error: {e}"))?;
            guard.ducked_processes()
        };

        if ducked.is_empty() {
            return Ok(false);
        }

        if fade_ms == 0 {
            // Strictly synchronous restore on the calling thread for crash safety.
            let mut restore_targets = Vec::with_capacity(ducked.len());
            {
                let mut guard = self
                    .tracker
                    .lock()
                    .map_err(|e| format!("fade tracker lock error: {e}"))?;
                for (proc_key, _baseline) in ducked {
                    // begin_restore bumps generation, cancelling any in-flight fade worker.
                    if let Some((_from, baseline, generation)) = guard.begin_restore(&proc_key) {
                        restore_targets.push((proc_key, baseline, generation));
                    }
                }
            }

            if restore_targets.is_empty() {
                return Ok(false);
            }

            let entries = enumerate_render_sessions();
            let mut applied_any = false;
            if let Ok(entries) = &entries {
                for (proc_key, baseline, _generation) in &restore_targets {
                    if apply_volume_for_process(entries, proc_key, *baseline) {
                        applied_any = true;
                    }
                }
            }

            if let Ok(mut guard) = self.tracker.lock() {
                for (proc_key, baseline, generation) in restore_targets {
                    let _ = guard.set_current(&proc_key, baseline, generation);
                    guard.remove_if_restored(&proc_key, generation);
                }
            }

            return match entries {
                Ok(_) => Ok(applied_any),
                Err(err) => Err(err),
            };
        }

        let mut applied_any = false;
        for (proc_key, _baseline) in ducked {
            if self.restore_app(&proc_key, fade_ms)? {
                applied_any = true;
            }
        }
        Ok(applied_any)
    }
}
