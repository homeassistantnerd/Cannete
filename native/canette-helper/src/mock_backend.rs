use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Mutex;

use canette_helper::classifier::classify_app;
use canette_helper::fade::VolumeFadeTracker;
use canette_helper::protocol::{MediaAction, MediaSessionInfo, PlaybackStatus, ProbeResult};

use crate::MediaBackend;

#[derive(Default)]
struct MockState {
    sessions: Vec<MediaSessionInfo>,
    tracker: VolumeFadeTracker,
}

/// Thread-safe mock backend used on non-Windows hosts and in unit tests.
pub struct MockBackend {
    state: Mutex<MockState>,
    is_mouse_down: AtomicBool,
    resolve_audio_peak_bits: AtomicU32,
    restore_all_calls: AtomicUsize,
    last_restore_all_fade_ms: AtomicU32,
}

impl Default for MockBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl MockBackend {
    pub fn new() -> Self {
        let spotify = classify_app("Spotify.exe", Some("spotify.exe"));
        let apple_music = classify_app("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App", Some("applemusic.exe"));
        let chrome = classify_app("Chrome", Some("chrome.exe"));

        let sessions = vec![
            MediaSessionInfo {
                id: format!("{}::spotify.exe", spotify.process_name.to_lowercase()),
                aumid: "Spotify.exe".to_string(),
                process_name: spotify.process_name,
                display_name: spotify.display_name,
                kind: spotify.kind,
                is_browser: spotify.is_browser,
                title: "Midnight City".to_string(),
                artist: "M83".to_string(),
                album: "Hurry Up, We're Dreaming".to_string(),
                playback_status: PlaybackStatus::Playing,
                volume: 0.85,
                is_ducked: false,
            },
            MediaSessionInfo {
                id: format!(
                    "{}::appleinc.applemusicwin_nzyj5cx40ttqa!app",
                    apple_music.process_name.to_lowercase()
                ),
                aumid: "AppleInc.AppleMusicWin_nzyj5cx40ttqa!App".to_string(),
                process_name: apple_music.process_name,
                display_name: apple_music.display_name,
                kind: apple_music.kind,
                is_browser: apple_music.is_browser,
                title: "Intro".to_string(),
                artist: "The xx".to_string(),
                album: "xx".to_string(),
                playback_status: PlaybackStatus::Paused,
                volume: 1.0,
                is_ducked: false,
            },
            MediaSessionInfo {
                id: format!("{}::chrome", chrome.process_name.to_lowercase()),
                aumid: "Chrome".to_string(),
                process_name: chrome.process_name,
                display_name: chrome.display_name,
                kind: chrome.kind,
                is_browser: chrome.is_browser,
                title: "Lo-fi Beats".to_string(),
                artist: "YouTube Music".to_string(),
                album: String::new(),
                playback_status: PlaybackStatus::Paused,
                volume: 0.9,
                is_ducked: false,
            },
        ];

        Self {
            state: Mutex::new(MockState {
                sessions,
                tracker: VolumeFadeTracker::new(),
            }),
            is_mouse_down: AtomicBool::new(false),
            resolve_audio_peak_bits: AtomicU32::new(0.0_f32.to_bits()),
            restore_all_calls: AtomicUsize::new(0),
            last_restore_all_fade_ms: AtomicU32::new(u32::MAX),
        }
    }

    #[cfg(test)]
    pub fn set_probe(&self, is_mouse_down: bool, resolve_audio_peak: f32) {
        self.is_mouse_down.store(is_mouse_down, Ordering::SeqCst);
        self.resolve_audio_peak_bits
            .store(resolve_audio_peak.clamp(0.0, 1.0).to_bits(), Ordering::SeqCst);
    }

    #[cfg(test)]
    pub fn restore_all_calls(&self) -> usize {
        self.restore_all_calls.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn last_restore_all_fade_ms(&self) -> u32 {
        self.last_restore_all_fade_ms.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn is_ducked(&self, process_name: &str) -> bool {
        let key = process_name.to_lowercase();
        let state = self.state.lock().expect("mock state lock");
        state.tracker.is_ducked(&key)
    }
}

impl MediaBackend for MockBackend {
    fn platform(&self) -> &'static str {
        "mock"
    }

    fn get_sessions(&self) -> Result<Vec<MediaSessionInfo>, String> {
        let state = self.state.lock().map_err(|e| format!("mock lock error: {e}"))?;
        Ok(state.sessions.clone())
    }

    fn get_probe(&self) -> Result<ProbeResult, String> {
        Ok(ProbeResult {
            is_mouse_down: self.is_mouse_down.load(Ordering::SeqCst),
            resolve_audio_peak: f32::from_bits(
                self.resolve_audio_peak_bits.load(Ordering::SeqCst),
            ),
        })
    }

    fn duck_app(&self, process_name: &str, factor: f32, _fade_ms: u32) -> Result<bool, String> {
        let key = process_name.to_lowercase();
        let mut state = self.state.lock().map_err(|e| format!("mock lock error: {e}"))?;

        let observed = state
            .sessions
            .iter()
            .filter(|s| s.process_name.eq_ignore_ascii_case(&key))
            .map(|s| s.volume)
            .reduce(f32::max);

        let Some(observed_vol) = observed else {
            return Ok(false);
        };

        let (_from, target, generation) = state.tracker.begin_duck(&key, observed_vol, factor);
        let _ = state.tracker.set_current(&key, target, generation);

        for session in &mut state.sessions {
            if session.process_name.eq_ignore_ascii_case(&key) {
                session.volume = target;
                session.is_ducked = true;
            }
        }

        Ok(true)
    }

    fn restore_app(&self, process_name: &str, _fade_ms: u32) -> Result<bool, String> {
        let key = process_name.to_lowercase();
        let mut state = self.state.lock().map_err(|e| format!("mock lock error: {e}"))?;

        let Some((_from, baseline, generation)) = state.tracker.begin_restore(&key) else {
            return Ok(false);
        };
        let _ = state.tracker.set_current(&key, baseline, generation);
        state.tracker.remove_if_restored(&key, generation);

        let mut matched = false;
        for session in &mut state.sessions {
            if session.process_name.eq_ignore_ascii_case(&key) {
                session.volume = baseline;
                session.is_ducked = false;
                matched = true;
            }
        }

        Ok(matched)
    }

    fn restore_all(&self, fade_ms: u32) -> Result<bool, String> {
        self.restore_all_calls.fetch_add(1, Ordering::SeqCst);
        self.last_restore_all_fade_ms
            .store(fade_ms, Ordering::SeqCst);

        let mut state = self.state.lock().map_err(|e| format!("mock lock error: {e}"))?;
        let ducked = state.tracker.ducked_processes();
        if ducked.is_empty() {
            return Ok(false);
        }

        let mut restored_any = false;
        for (proc_key, _baseline) in ducked {
            if let Some((_from, baseline, generation)) = state.tracker.begin_restore(&proc_key) {
                let _ = state.tracker.set_current(&proc_key, baseline, generation);
                state.tracker.remove_if_restored(&proc_key, generation);
                for session in &mut state.sessions {
                    if session.process_name.eq_ignore_ascii_case(&proc_key) {
                        session.volume = baseline;
                        session.is_ducked = false;
                        restored_any = true;
                    }
                }
            }
        }

        Ok(restored_any)
    }

    fn media_control(&self, session_id: &str, action: MediaAction) -> Result<bool, String> {
        let mut state = self.state.lock().map_err(|e| format!("mock lock error: {e}"))?;
        let Some(session) = state.sessions.iter_mut().find(|s| s.id == session_id) else {
            return Ok(false);
        };

        match action {
            MediaAction::Play => session.playback_status = PlaybackStatus::Playing,
            MediaAction::Pause => session.playback_status = PlaybackStatus::Paused,
            MediaAction::Toggle => {
                session.playback_status = match session.playback_status {
                    PlaybackStatus::Playing => PlaybackStatus::Paused,
                    _ => PlaybackStatus::Playing,
                };
            }
            MediaAction::Next | MediaAction::Previous => {}
        }

        Ok(true)
    }
}
