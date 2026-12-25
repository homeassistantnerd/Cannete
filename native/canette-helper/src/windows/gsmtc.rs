use std::collections::HashMap;
use std::sync::Mutex;

use canette_helper::classifier;
use canette_helper::protocol::{MediaAction, MediaSessionInfo, PlaybackStatus};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus,
};

fn build_session_id(
    process_name: &str,
    aumid: &str,
    seen_ids: &mut HashMap<String, usize>,
) -> String {
    let base = format!("{}::{}", process_name.to_lowercase(), aumid.to_lowercase());
    let count = seen_ids.entry(base.clone()).or_insert(0);
    let id = if *count == 0 {
        base
    } else {
        format!("{base}::{}", *count)
    };
    *count += 1;
    id
}

fn map_playback_status(
    status: GlobalSystemMediaTransportControlsSessionPlaybackStatus,
) -> PlaybackStatus {
    match status {
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing => PlaybackStatus::Playing,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused => PlaybackStatus::Paused,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped => PlaybackStatus::Stopped,
        _ => PlaybackStatus::Unknown,
    }
}

pub struct GsmtcController {
    manager: Mutex<Option<GlobalSystemMediaTransportControlsSessionManager>>,
}

impl Default for GsmtcController {
    fn default() -> Self {
        Self::new()
    }
}

impl GsmtcController {
    pub fn new() -> Self {
        Self {
            manager: Mutex::new(None),
        }
    }

    fn fetch_sessions(&self) -> Result<Vec<GlobalSystemMediaTransportControlsSession>, String> {
        let mut guard = self
            .manager
            .lock()
            .map_err(|e| format!("GSMTC lock error: {e}"))?;

        for attempt in 0..2 {
            if guard.is_none() {
                let req = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
                    .map_err(|e| format!("GSMTC RequestAsync failed: {e}"))?;
                let mgr = req
                    .get()
                    .map_err(|e| format!("GSMTC RequestAsync.get failed: {e}"))?;
                *guard = Some(mgr);
            }

            let mgr = guard.as_ref().expect("manager initialized");
            match mgr.GetSessions() {
                Ok(list) => {
                    let count = list
                        .Size()
                        .map_err(|e| format!("GSMTC sessions Size failed: {e}"))?;
                    let mut out = Vec::with_capacity(count as usize);
                    for i in 0..count {
                        if let Ok(session) = list.GetAt(i) {
                            out.push(session);
                        }
                    }
                    return Ok(out);
                }
                Err(err) => {
                    *guard = None;
                    if attempt == 1 {
                        return Err(format!("GSMTC GetSessions failed: {err}"));
                    }
                }
            }
        }

        Ok(Vec::new())
    }

    pub fn get_sessions<FV, FD>(
        &self,
        volume_lookup: FV,
        ducked_lookup: FD,
    ) -> Result<Vec<MediaSessionInfo>, String>
    where
        FV: Fn(&str) -> f32,
        FD: Fn(&str) -> bool,
    {
        let raw_sessions = self.fetch_sessions()?;
        let mut seen_ids = HashMap::new();
        let mut results = Vec::with_capacity(raw_sessions.len());

        for session in raw_sessions {
            let aumid = match session.SourceAppUserModelId() {
                Ok(id) => id.to_string(),
                Err(_) => continue,
            };

            let classification = classifier::classify_app(&aumid, None);
            let id = build_session_id(&classification.process_name, &aumid, &mut seen_ids);

            let (title, artist, album) = session
                .TryGetMediaPropertiesAsync()
                .ok()
                .and_then(|op| op.get().ok())
                .map(|props| {
                    let title = props.Title().map(|s| s.to_string()).unwrap_or_default();
                    let artist = props.Artist().map(|s| s.to_string()).unwrap_or_default();
                    let album = props
                        .AlbumTitle()
                        .map(|s| s.to_string())
                        .unwrap_or_default();
                    (title, artist, album)
                })
                .unwrap_or_default();

            let playback_status = session
                .GetPlaybackInfo()
                .ok()
                .and_then(|info| info.PlaybackStatus().ok())
                .map(map_playback_status)
                .unwrap_or(PlaybackStatus::Unknown);

            let volume = volume_lookup(&classification.process_name).clamp(0.0, 1.0);
            let is_ducked = ducked_lookup(&classification.process_name);

            results.push(MediaSessionInfo {
                id,
                aumid,
                process_name: classification.process_name,
                display_name: classification.display_name,
                kind: classification.kind,
                is_browser: classification.is_browser,
                title,
                artist,
                album,
                playback_status,
                volume,
                is_ducked,
            });
        }

        Ok(results)
    }

    pub fn media_control(&self, session_id: &str, action: MediaAction) -> Result<bool, String> {
        let raw_sessions = self.fetch_sessions()?;
        let mut seen_ids = HashMap::new();

        for session in raw_sessions {
            let aumid = match session.SourceAppUserModelId() {
                Ok(id) => id.to_string(),
                Err(_) => continue,
            };

            let classification = classifier::classify_app(&aumid, None);
            let id = build_session_id(&classification.process_name, &aumid, &mut seen_ids);
            if id != session_id {
                continue;
            }

            let op = match action {
                MediaAction::Play => session.TryPlayAsync(),
                MediaAction::Pause => session.TryPauseAsync(),
                MediaAction::Toggle => session.TryTogglePlayPauseAsync(),
                MediaAction::Next => session.TrySkipNextAsync(),
                MediaAction::Previous => session.TrySkipPreviousAsync(),
            }
            .map_err(|e| format!("GSMTC media control invoke failed: {e}"))?;

            return op
                .get()
                .map_err(|e| format!("GSMTC media control await failed: {e}"));
        }

        Ok(false)
    }
}
