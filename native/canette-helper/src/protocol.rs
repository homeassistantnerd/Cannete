use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayerKind {
    Spotify,
    AppleMusic,
    YoutubeMusicApp,
    Browser,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    Playing,
    Paused,
    Stopped,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaAction {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSessionInfo {
    pub id: String,
    pub aumid: String,
    pub process_name: String,
    pub display_name: String,
    pub kind: PlayerKind,
    pub is_browser: bool,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub playback_status: PlaybackStatus,
    pub volume: f32,
    pub is_ducked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub is_mouse_down: bool,
    pub resolve_audio_peak: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RpcResponse {
    pub fn ok(id: u64, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: u64, msg: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(msg.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcEvent {
    pub event: String,
    pub data: Value,
}

impl RpcEvent {
    pub fn sessions_updated(sessions: Vec<MediaSessionInfo>) -> Self {
        Self {
            event: "sessions_updated".to_string(),
            data: json!({ "sessions": sessions }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuckAppParams {
    pub process_name: String,
    pub factor: f32,
    pub fade_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreAppParams {
    pub process_name: String,
    pub fade_ms: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreAllParams {
    pub fade_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaControlParams {
    pub session_id: String,
    pub action: MediaAction,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn player_kind_serializes_as_snake_case() {
        assert_eq!(
            serde_json::to_value(PlayerKind::Spotify).unwrap(),
            json!("spotify")
        );
        assert_eq!(
            serde_json::to_value(PlayerKind::AppleMusic).unwrap(),
            json!("apple_music")
        );
        assert_eq!(
            serde_json::to_value(PlayerKind::YoutubeMusicApp).unwrap(),
            json!("youtube_music_app")
        );
        assert_eq!(
            serde_json::to_value(PlayerKind::Browser).unwrap(),
            json!("browser")
        );
        assert_eq!(
            serde_json::to_value(PlayerKind::Other).unwrap(),
            json!("other")
        );
        assert_eq!(
            serde_json::from_value::<PlayerKind>(json!("youtube_music_app")).unwrap(),
            PlayerKind::YoutubeMusicApp
        );
    }

    #[test]
    fn playback_status_serializes_as_lowercase() {
        assert_eq!(
            serde_json::to_value(PlaybackStatus::Playing).unwrap(),
            json!("playing")
        );
        assert_eq!(
            serde_json::to_value(PlaybackStatus::Paused).unwrap(),
            json!("paused")
        );
        assert_eq!(
            serde_json::to_value(PlaybackStatus::Stopped).unwrap(),
            json!("stopped")
        );
        assert_eq!(
            serde_json::to_value(PlaybackStatus::Unknown).unwrap(),
            json!("unknown")
        );
    }

    #[test]
    fn media_action_serializes_as_lowercase() {
        assert_eq!(
            serde_json::to_value(MediaAction::Play).unwrap(),
            json!("play")
        );
        assert_eq!(
            serde_json::to_value(MediaAction::Pause).unwrap(),
            json!("pause")
        );
        assert_eq!(
            serde_json::to_value(MediaAction::Toggle).unwrap(),
            json!("toggle")
        );
        assert_eq!(
            serde_json::to_value(MediaAction::Next).unwrap(),
            json!("next")
        );
        assert_eq!(
            serde_json::to_value(MediaAction::Previous).unwrap(),
            json!("previous")
        );
    }

    #[test]
    fn media_session_info_matches_typescript_camel_case_contract() {
        let session = MediaSessionInfo {
            id: "spotify.exe::spotifyab.spotifymusic".to_string(),
            aumid: "SpotifyAB.SpotifyMusic".to_string(),
            process_name: "spotify.exe".to_string(),
            display_name: "Spotify".to_string(),
            kind: PlayerKind::Spotify,
            is_browser: false,
            title: "Track".to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            playback_status: PlaybackStatus::Playing,
            volume: 0.75,
            is_ducked: true,
        };

        let value = serde_json::to_value(&session).unwrap();
        let obj = value.as_object().unwrap();
        assert_eq!(obj.len(), 12);
        assert_eq!(value["id"], "spotify.exe::spotifyab.spotifymusic");
        assert_eq!(value["aumid"], "SpotifyAB.SpotifyMusic");
        assert_eq!(value["processName"], "spotify.exe");
        assert_eq!(value["displayName"], "Spotify");
        assert_eq!(value["kind"], "spotify");
        assert_eq!(value["isBrowser"], false);
        assert_eq!(value["title"], "Track");
        assert_eq!(value["artist"], "Artist");
        assert_eq!(value["album"], "Album");
        assert_eq!(value["playbackStatus"], "playing");
        assert_eq!(value["volume"], 0.75);
        assert_eq!(value["isDucked"], true);

        let roundtrip: MediaSessionInfo = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, session);
    }

    #[test]
    fn probe_result_matches_camel_case_contract() {
        let probe = ProbeResult {
            is_mouse_down: true,
            resolve_audio_peak: 0.25,
        };
        let value = serde_json::to_value(probe).unwrap();
        assert_eq!(
            value,
            json!({
                "isMouseDown": true,
                "resolveAudioPeak": 0.25
            })
        );
    }

    #[test]
    fn rpc_request_defaults_missing_params() {
        let req: RpcRequest = serde_json::from_str(r#"{"id":7,"method":"ping"}"#).unwrap();
        assert_eq!(req.id, 7);
        assert_eq!(req.method, "ping");
        assert_eq!(req.params, Value::Null);
    }

    #[test]
    fn rpc_response_omits_absent_optional_fields() {
        let ok_val = serde_json::to_value(RpcResponse::ok(1, json!({ "pong": true }))).unwrap();
        assert_eq!(ok_val, json!({ "id": 1, "ok": true, "result": { "pong": true } }));
        assert!(ok_val.get("error").is_none());

        let err_val = serde_json::to_value(RpcResponse::err(2, "boom")).unwrap();
        assert_eq!(err_val, json!({ "id": 2, "ok": false, "error": "boom" }));
        assert!(err_val.get("result").is_none());
    }

    #[test]
    fn rpc_event_sessions_updated_shape() {
        let session = MediaSessionInfo {
            id: "s1".to_string(),
            aumid: "com.github.th-ch.youtube-music".to_string(),
            process_name: "youtube music.exe".to_string(),
            display_name: "YouTube Music".to_string(),
            kind: PlayerKind::YoutubeMusicApp,
            is_browser: false,
            title: "Song".to_string(),
            artist: "Singer".to_string(),
            album: "".to_string(),
            playback_status: PlaybackStatus::Paused,
            volume: 1.0,
            is_ducked: false,
        };

        let event = RpcEvent::sessions_updated(vec![session.clone()]);
        let val = serde_json::to_value(event).unwrap();
        assert_eq!(val["event"], "sessions_updated");
        assert_eq!(val["data"]["sessions"][0]["kind"], "youtube_music_app");
        assert_eq!(val["data"]["sessions"][0]["playbackStatus"], "paused");
        assert_eq!(val["data"]["sessions"][0]["processName"], session.process_name);
    }

    #[test]
    fn param_structs_deserialize_camel_case() {
        let duck: DuckAppParams = serde_json::from_value(json!({
            "processName": "spotify.exe",
            "factor": 0.2,
            "fadeMs": 120
        }))
        .unwrap();
        assert_eq!(duck.process_name, "spotify.exe");
        assert_eq!(duck.factor, 0.2);
        assert_eq!(duck.fade_ms, 120);

        let restore: RestoreAppParams = serde_json::from_value(json!({
            "processName": "applemusic.exe",
            "fadeMs": 350
        }))
        .unwrap();
        assert_eq!(restore.process_name, "applemusic.exe");
        assert_eq!(restore.fade_ms, 350);

        let restore_all: RestoreAllParams = serde_json::from_value(json!({
            "fadeMs": 0
        }))
        .unwrap();
        assert_eq!(restore_all.fade_ms, 0);

        let control: MediaControlParams = serde_json::from_value(json!({
            "sessionId": "abc",
            "action": "toggle"
        }))
        .unwrap();
        assert_eq!(control.session_id, "abc");
        assert_eq!(control.action, MediaAction::Toggle);
    }
}
