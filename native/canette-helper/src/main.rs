#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "console")]

use std::io::{self, BufRead, Write};

use canette_helper::protocol::{
    DuckAppParams, MediaAction, MediaControlParams, MediaSessionInfo, ProbeResult,
    RestoreAllParams, RestoreAppParams, RpcRequest, RpcResponse,
};
use serde_json::json;

#[cfg(not(windows))]
mod mock_backend;
#[cfg(windows)]
mod windows;

pub trait MediaBackend {
    fn platform(&self) -> &'static str;
    fn get_sessions(&self) -> Result<Vec<MediaSessionInfo>, String>;
    fn get_probe(&self) -> Result<ProbeResult, String>;
    fn duck_app(&self, process_name: &str, factor: f32, fade_ms: u32) -> Result<bool, String>;
    fn restore_app(&self, process_name: &str, fade_ms: u32) -> Result<bool, String>;
    fn restore_all(&self, fade_ms: u32) -> Result<bool, String>;
    fn media_control(&self, session_id: &str, action: MediaAction) -> Result<bool, String>;
}

/// Crash-safety guard: synchronously restores all ducked apps whenever the
/// helper exits normally, hits EOF/broken pipe, or unwinds on panic.
struct RestoreGuard<'a>(&'a dyn MediaBackend);

impl Drop for RestoreGuard<'_> {
    fn drop(&mut self) {
        let _ = self.0.restore_all(0);
    }
}

fn parse_params<T: serde::de::DeserializeOwned>(
    req: &RpcRequest,
) -> Result<T, RpcResponse> {
    serde_json::from_value(req.params.clone())
        .map_err(|err| RpcResponse::err(req.id, format!("invalid params for {}: {err}", req.method)))
}

pub fn handle_request(backend: &dyn MediaBackend, req: &RpcRequest) -> (RpcResponse, bool) {
    match req.method.as_str() {
        "ping" => (
            RpcResponse::ok(
                req.id,
                json!({
                    "pong": true,
                    "platform": backend.platform(),
                }),
            ),
            false,
        ),
        "get_sessions" => match backend.get_sessions() {
            Ok(sessions) => (RpcResponse::ok(req.id, json!({ "sessions": sessions })), false),
            Err(err) => (RpcResponse::err(req.id, err), false),
        },
        "get_probe" => match backend.get_probe() {
            Ok(probe) => match serde_json::to_value(probe) {
                Ok(val) => (RpcResponse::ok(req.id, val), false),
                Err(err) => (RpcResponse::err(req.id, format!("serialize probe error: {err}")), false),
            },
            Err(err) => (RpcResponse::err(req.id, err), false),
        },
        "duck_app" => {
            let params: DuckAppParams = match parse_params(req) {
                Ok(p) => p,
                Err(resp) => return (resp, false),
            };
            match backend.duck_app(&params.process_name, params.factor, params.fade_ms) {
                Ok(applied) => (RpcResponse::ok(req.id, json!({ "applied": applied })), false),
                Err(err) => (RpcResponse::err(req.id, err), false),
            }
        }
        "restore_app" => {
            let params: RestoreAppParams = match parse_params(req) {
                Ok(p) => p,
                Err(resp) => return (resp, false),
            };
            match backend.restore_app(&params.process_name, params.fade_ms) {
                Ok(applied) => (RpcResponse::ok(req.id, json!({ "applied": applied })), false),
                Err(err) => (RpcResponse::err(req.id, err), false),
            }
        }
        "restore_all" => {
            let params: RestoreAllParams = match parse_params(req) {
                Ok(p) => p,
                Err(resp) => return (resp, false),
            };
            match backend.restore_all(params.fade_ms) {
                Ok(applied) => (RpcResponse::ok(req.id, json!({ "applied": applied })), false),
                Err(err) => (RpcResponse::err(req.id, err), false),
            }
        }
        "media_control" => {
            let params: MediaControlParams = match parse_params(req) {
                Ok(p) => p,
                Err(resp) => return (resp, false),
            };
            match backend.media_control(&params.session_id, params.action) {
                Ok(applied) => (RpcResponse::ok(req.id, json!({ "applied": applied })), false),
                Err(err) => (RpcResponse::err(req.id, err), false),
            }
        }
        "shutdown" => {
            let _ = backend.restore_all(0);
            (RpcResponse::ok(req.id, json!({ "ok": true })), true)
        }
        other => (
            RpcResponse::err(req.id, format!("unknown method: {other}")),
            false,
        ),
    }
}

fn write_response<W: Write>(writer: &mut W, resp: &RpcResponse) -> io::Result<()> {
    let encoded = serde_json::to_string(resp)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    writer.write_all(encoded.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

pub fn run_loop<R: BufRead, W: Write>(
    backend: &dyn MediaBackend,
    reader: R,
    mut writer: W,
) -> io::Result<()> {
    let _restore_guard = RestoreGuard(backend);
    let mut should_exit = false;

    for line_result in reader.lines() {
        let line = match line_result {
            Ok(line) => line,
            Err(err) => {
                eprintln!("canette-helper stdin read error: {err}");
                break;
            }
        };

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => req,
            Err(err) => {
                let err_resp = RpcResponse::err(0, format!("invalid request: {err}"));
                if write_response(&mut writer, &err_resp).is_err() {
                    break;
                }
                continue;
            }
        };

        let (resp, exit_now) = handle_request(backend, &req);
        if write_response(&mut writer, &resp).is_err() {
            break;
        }

        if exit_now {
            should_exit = true;
            break;
        }
    }

    if !should_exit {
        // Explicit restore on stdin EOF before RestoreGuard drops.
        let _ = backend.restore_all(0);
    }

    Ok(())
}

#[cfg(windows)]
fn create_backend() -> Box<dyn MediaBackend> {
    match windows::WindowsBackend::new() {
        Ok(backend) => Box::new(backend),
        Err(err) => {
            eprintln!("canette-helper failed to initialize Windows backend: {err}");
            std::process::exit(1);
        }
    }
}

#[cfg(not(windows))]
fn create_backend() -> Box<dyn MediaBackend> {
    Box::new(mock_backend::MockBackend::new())
}

fn main() {
    let backend = create_backend();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let reader = stdin.lock();
    let writer = stdout.lock();

    if let Err(err) = run_loop(backend.as_ref(), reader, writer) {
        eprintln!("canette-helper exited with error: {err}");
    }
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;
    use canette_helper::protocol::PlaybackStatus;
    use std::io::Cursor;

    fn make_req(id: u64, method: &str, params: serde_json::Value) -> RpcRequest {
        RpcRequest {
            id,
            method: method.to_string(),
            params,
        }
    }

    fn parse_lines(bytes: &[u8]) -> Vec<serde_json::Value> {
        String::from_utf8(bytes.to_vec())
            .expect("utf8 output")
            .lines()
            .map(|line| serde_json::from_str(line).expect("valid json line"))
            .collect()
    }

    #[test]
    fn handle_ping() {
        let backend = mock_backend::MockBackend::new();
        let (resp, exit) = handle_request(&backend, &make_req(1, "ping", json!({})));
        assert!(!exit);
        assert!(resp.ok);
        assert_eq!(resp.id, 1);
        let result = resp.result.unwrap();
        assert_eq!(result["pong"], json!(true));
        assert_eq!(result["platform"], json!("mock"));
    }

    #[test]
    fn handle_get_sessions() {
        let backend = mock_backend::MockBackend::new();
        let (resp, exit) = handle_request(&backend, &make_req(2, "get_sessions", json!({})));
        assert!(!exit);
        assert!(resp.ok);
        let sessions = resp.result.unwrap()["sessions"]
            .as_array()
            .cloned()
            .expect("sessions array");
        assert!(sessions.len() >= 3);
        assert!(sessions.iter().any(|s| s["processName"] == "spotify.exe"));
        assert!(sessions.iter().any(|s| s["processName"] == "applemusic.exe"));
        assert!(sessions.iter().any(|s| s["processName"] == "chrome.exe"));
    }

    #[test]
    fn handle_get_probe() {
        let backend = mock_backend::MockBackend::new();
        backend.set_probe(true, 0.42);
        let (resp, exit) = handle_request(&backend, &make_req(3, "get_probe", json!({})));
        assert!(!exit);
        assert!(resp.ok);
        let result = resp.result.unwrap();
        assert_eq!(result["isMouseDown"], json!(true));
        let peak = result["resolveAudioPeak"].as_f64().unwrap();
        assert!((peak - 0.42).abs() < 1e-4);
    }

    #[test]
    fn handle_duck_restore_and_restore_all() {
        let backend = mock_backend::MockBackend::new();

        let (resp, exit) = handle_request(
            &backend,
            &make_req(
                4,
                "duck_app",
                json!({ "processName": "spotify.exe", "factor": 0.25, "fadeMs": 120 }),
            ),
        );
        assert!(!exit);
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["applied"], json!(true));
        assert!(backend.is_ducked("spotify.exe"));

        let (resp, exit) = handle_request(
            &backend,
            &make_req(
                5,
                "restore_app",
                json!({ "processName": "spotify.exe", "fadeMs": 200 }),
            ),
        );
        assert!(!exit);
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["applied"], json!(true));
        assert!(!backend.is_ducked("spotify.exe"));

        let _ = handle_request(
            &backend,
            &make_req(
                6,
                "duck_app",
                json!({ "processName": "applemusic.exe", "factor": 0.2, "fadeMs": 0 }),
            ),
        );
        assert!(backend.is_ducked("applemusic.exe"));

        let (resp, exit) = handle_request(
            &backend,
            &make_req(7, "restore_all", json!({ "fadeMs": 0 })),
        );
        assert!(!exit);
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["applied"], json!(true));
        assert!(!backend.is_ducked("applemusic.exe"));
        assert_eq!(backend.restore_all_calls(), 1);
    }

    #[test]
    fn handle_media_control() {
        let backend = mock_backend::MockBackend::new();
        let sessions = backend.get_sessions().unwrap();
        let spotify = sessions
            .iter()
            .find(|s| s.process_name == "spotify.exe")
            .unwrap();
        assert_eq!(spotify.playback_status, PlaybackStatus::Playing);

        let (resp, exit) = handle_request(
            &backend,
            &make_req(
                8,
                "media_control",
                json!({ "sessionId": spotify.id, "action": "pause" }),
            ),
        );
        assert!(!exit);
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["applied"], json!(true));

        let updated = backend.get_sessions().unwrap();
        let spotify_after = updated
            .iter()
            .find(|s| s.process_name == "spotify.exe")
            .unwrap();
        assert_eq!(spotify_after.playback_status, PlaybackStatus::Paused);

        let (missing_resp, _) = handle_request(
            &backend,
            &make_req(
                9,
                "media_control",
                json!({ "sessionId": "nonexistent::id", "action": "toggle" }),
            ),
        );
        assert!(missing_resp.ok);
        assert_eq!(missing_resp.result.unwrap()["applied"], json!(false));
    }

    #[test]
    fn handle_shutdown_restores_all_and_requests_exit() {
        let backend = mock_backend::MockBackend::new();
        backend.duck_app("spotify.exe", 0.2, 0).unwrap();
        assert!(backend.is_ducked("spotify.exe"));

        let (resp, exit) = handle_request(&backend, &make_req(10, "shutdown", json!({})));
        assert!(exit);
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["ok"], json!(true));
        assert!(!backend.is_ducked("spotify.exe"));
        assert_eq!(backend.restore_all_calls(), 1);
        assert_eq!(backend.last_restore_all_fade_ms(), 0);
    }

    #[test]
    fn handle_unknown_method_and_invalid_params() {
        let backend = mock_backend::MockBackend::new();
        let (resp, exit) = handle_request(&backend, &make_req(11, "bogus_op", json!({})));
        assert!(!exit);
        assert!(!resp.ok);
        assert_eq!(resp.id, 11);
        assert!(resp.error.unwrap().contains("unknown method: bogus_op"));

        let (bad_params, exit) = handle_request(&backend, &make_req(12, "duck_app", json!({})));
        assert!(!exit);
        assert!(!bad_params.ok);
        assert_eq!(bad_params.id, 12);
    }

    #[test]
    fn run_loop_ignores_empty_handles_malformed_and_restores_on_eof() {
        let backend = mock_backend::MockBackend::new();
        let input = concat!(
            "\n",
            "   \n",
            "{not valid json\n",
            "{\"id\":1,\"method\":\"duck_app\",\"params\":{\"processName\":\"spotify.exe\",\"factor\":0.2,\"fadeMs\":0}}\n",
            "{\"id\":2,\"method\":\"ping\",\"params\":{}}\n",
        );

        let mut output = Vec::new();
        run_loop(&backend, Cursor::new(input.as_bytes()), &mut output).expect("run_loop ok");

        let responses = parse_lines(&output);
        assert_eq!(responses.len(), 3);
        assert_eq!(responses[0]["id"], json!(0));
        assert_eq!(responses[0]["ok"], json!(false));
        assert_eq!(responses[1]["id"], json!(1));
        assert_eq!(responses[1]["ok"], json!(true));
        assert_eq!(responses[1]["result"]["applied"], json!(true));
        assert_eq!(responses[2]["id"], json!(2));
        assert_eq!(responses[2]["ok"], json!(true));
        assert_eq!(responses[2]["result"]["pong"], json!(true));

        // EOF must have restored ducked apps automatically via explicit restore + RestoreGuard.
        assert!(!backend.is_ducked("spotify.exe"));
        assert!(backend.restore_all_calls() >= 1);
        assert_eq!(backend.last_restore_all_fade_ms(), 0);
    }

    #[test]
    fn restore_guard_restores_on_drop() {
        let backend = mock_backend::MockBackend::new();
        backend.duck_app("chrome.exe", 0.3, 0).unwrap();
        assert!(backend.is_ducked("chrome.exe"));

        {
            let _guard = RestoreGuard(&backend);
        }

        assert!(!backend.is_ducked("chrome.exe"));
        assert_eq!(backend.restore_all_calls(), 1);
        assert_eq!(backend.last_restore_all_fade_ms(), 0);
    }
}
