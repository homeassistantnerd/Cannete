use crate::protocol::PlayerKind;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppClassification {
    pub kind: PlayerKind,
    pub display_name: String,
    pub process_name: String,
    pub is_browser: bool,
    pub priority: u8,
}

const BROWSER_RULES: &[(&str, &str, &str)] = &[
    ("chrome.exe", "chrome", "Chrome"),
    ("msedge.exe", "msedge", "Edge"),
    ("firefox.exe", "firefox", "Firefox"),
    ("brave.exe", "brave", "Brave"),
    ("opera.exe", "opera", "Opera"),
    ("vivaldi.exe", "vivaldi", "Vivaldi"),
    ("arc.exe", "arc", "Arc"),
    ("zen.exe", "zen", "Zen"),
];

fn has_token(lower: &str, token: &str) -> bool {
    lower
        .split(['.', '_', '-', '!', '\\', '/', ' ', ':'])
        .any(|part| part == token)
}

fn strip_exe_suffix(name: &str) -> &str {
    if name.len() >= 4 && name[name.len() - 4..].eq_ignore_ascii_case(".exe") {
        &name[..name.len() - 4]
    } else {
        name
    }
}

fn derive_fallback_display_name(aumid: &str, process_name: Option<&str>) -> String {
    if let Some(proc_name) = process_name {
        let base = proc_name
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or(proc_name)
            .trim();
        let stripped = strip_exe_suffix(base);
        if !stripped.is_empty() {
            return stripped.to_string();
        }
    }

    let trimmed = aumid.trim();
    if trimmed.is_empty() {
        return "Unknown".to_string();
    }

    let candidate = trimmed
        .rsplit('!')
        .next()
        .unwrap_or(trimmed)
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed);
    let stripped = strip_exe_suffix(candidate.trim());
    if stripped.is_empty() {
        trimmed.to_string()
    } else if stripped.eq_ignore_ascii_case("app") {
        // Store AUMIDs often end with "!App"; fall back to the package prefix before "!"
        let pkg = trimmed.split('!').next().unwrap_or(trimmed);
        let pkg_base = pkg.split('_').next().unwrap_or(pkg);
        pkg_base
            .rsplit('.')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(trimmed)
            .to_string()
    } else {
        stripped.to_string()
    }
}

fn matches_browser(aumid_lower: &str, proc_lower: Option<&str>, exe: &str, prefix: &str) -> bool {
    if let Some(p) = proc_lower {
        let base = p.rsplit(['\\', '/']).next().unwrap_or(p);
        if base == exe || base == prefix {
            return true;
        }
    }

    // Match explicit executable names, Chromium PWA prefixes (e.g. Chrome._crx_...),
    // and delimited AUMID tokens so short names like "arc"/"zen" avoid false positives.
    if aumid_lower == prefix
        || aumid_lower.contains(exe)
        || aumid_lower.contains(&format!("{prefix}._crx_"))
        || has_token(aumid_lower, prefix)
    {
        return true;
    }

    prefix == "msedge" && aumid_lower.contains("microsoftedge")
}

pub fn classify_app(aumid: &str, process_name: Option<&str>) -> AppClassification {
    let aumid_trimmed = aumid.trim();
    let aumid_lower = aumid_trimmed.to_lowercase();
    let proc_trimmed = process_name.map(str::trim).filter(|s| !s.is_empty());
    let proc_lower = proc_trimmed.map(str::to_lowercase);
    let proc_base_lower = proc_lower
        .as_deref()
        .map(|p| p.rsplit(['\\', '/']).next().unwrap_or(p));

    // Spotify (priority 4)
    if proc_base_lower == Some("spotify.exe")
        || aumid_lower.contains("spotifyab.spotifymusic")
        || aumid_lower.contains("spotify.exe")
        || aumid_lower == "spotify"
    {
        return AppClassification {
            kind: PlayerKind::Spotify,
            display_name: "Spotify".to_string(),
            process_name: "spotify.exe".to_string(),
            is_browser: false,
            priority: 4,
        };
    }

    // Apple Music (priority 3)
    if proc_base_lower == Some("applemusic.exe")
        || aumid_lower.contains("appleinc.applemusicwin")
        || aumid_lower.contains("applemusic.exe")
        || aumid_lower == "applemusic"
    {
        return AppClassification {
            kind: PlayerKind::AppleMusic,
            display_name: "Apple Music".to_string(),
            process_name: "applemusic.exe".to_string(),
            is_browser: false,
            priority: 3,
        };
    }

    // YouTube Music Desktop apps (priority 2)
    let is_ytm_proc = matches!(
        proc_base_lower,
        Some("youtube music.exe" | "youtube-music.exe" | "ytmdesktop.exe")
    ) || proc_lower.as_deref().is_some_and(|p| {
        p.contains("youtubemusic")
            || p.contains("th-ch")
            || p.contains("pear-desktop")
            || p.contains("ytmdesktop")
    });
    let is_ytm_aumid = aumid_lower.contains("youtube music.exe")
        || aumid_lower.contains("youtube-music.exe")
        || aumid_lower.contains("youtubemusic")
        || aumid_lower.contains("th-ch")
        || aumid_lower.contains("pear-desktop")
        || aumid_lower.contains("ytmdesktop");

    if is_ytm_proc || is_ytm_aumid {
        return AppClassification {
            kind: PlayerKind::YoutubeMusicApp,
            display_name: "YouTube Music".to_string(),
            process_name: proc_trimmed
                .map(str::to_string)
                .unwrap_or_else(|| "youtube music.exe".to_string()),
            is_browser: false,
            priority: 2,
        };
    }

    // Browsers & Chromium PWAs (priority 1)
    for &(exe, prefix, display) in BROWSER_RULES {
        let should_match_aumid = matches!(prefix, "chrome" | "msedge" | "firefox" | "brave")
            || aumid_lower == exe
            || aumid_lower.contains(exe)
            || has_token(&aumid_lower, prefix);

        if should_match_aumid && matches_browser(&aumid_lower, proc_lower.as_deref(), exe, prefix) {
            return AppClassification {
                kind: PlayerKind::Browser,
                display_name: display.to_string(),
                process_name: proc_trimmed
                    .map(str::to_string)
                    .unwrap_or_else(|| exe.to_string()),
                is_browser: true,
                priority: 1,
            };
        }

        if proc_base_lower == Some(exe) {
            return AppClassification {
                kind: PlayerKind::Browser,
                display_name: display.to_string(),
                process_name: proc_trimmed
                    .map(str::to_string)
                    .unwrap_or_else(|| exe.to_string()),
                is_browser: true,
                priority: 1,
            };
        }
    }

    // Fallback (priority 0)
    AppClassification {
        kind: PlayerKind::Other,
        display_name: derive_fallback_display_name(aumid_trimmed, proc_trimmed),
        process_name: proc_trimmed
            .map(str::to_string)
            .unwrap_or_else(|| aumid_trimmed.to_string()),
        is_browser: false,
        priority: 0,
    }
}

pub fn is_resolve_process(process_name: &str) -> bool {
    let base = process_name
        .trim()
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("");
    base.eq_ignore_ascii_case("resolve.exe")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_spotify_desktop_and_store_aumid() {
        let desktop = classify_app("Spotify.exe", None);
        assert_eq!(desktop.kind, PlayerKind::Spotify);
        assert_eq!(desktop.display_name, "Spotify");
        assert_eq!(desktop.process_name, "spotify.exe");
        assert!(!desktop.is_browser);
        assert_eq!(desktop.priority, 4);

        let store = classify_app("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify", None);
        assert_eq!(store.kind, PlayerKind::Spotify);
        assert_eq!(store.process_name, "spotify.exe");

        let by_proc = classify_app("UnknownAumid", Some("SPOTIFY.EXE"));
        assert_eq!(by_proc.kind, PlayerKind::Spotify);
        assert_eq!(by_proc.process_name, "spotify.exe");
    }

    #[test]
    fn classifies_apple_music_desktop_and_store_aumid() {
        let store = classify_app("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App", None);
        assert_eq!(store.kind, PlayerKind::AppleMusic);
        assert_eq!(store.display_name, "Apple Music");
        assert_eq!(store.process_name, "applemusic.exe");
        assert!(!store.is_browser);
        assert_eq!(store.priority, 3);

        let by_proc = classify_app("", Some("AppleMusic.exe"));
        assert_eq!(by_proc.kind, PlayerKind::AppleMusic);
    }

    #[test]
    fn classifies_youtube_music_desktop_variants() {
        let th_ch = classify_app("com.github.th-ch.youtube-music", None);
        assert_eq!(th_ch.kind, PlayerKind::YoutubeMusicApp);
        assert_eq!(th_ch.display_name, "YouTube Music");
        assert_eq!(th_ch.process_name, "youtube music.exe");
        assert!(!th_ch.is_browser);
        assert_eq!(th_ch.priority, 2);

        let pear = classify_app("pear-desktop", Some("YouTube Music.exe"));
        assert_eq!(pear.kind, PlayerKind::YoutubeMusicApp);
        assert_eq!(pear.process_name, "YouTube Music.exe");

        let ytmd = classify_app("app.ytmdesktop.desktop", Some("ytmdesktop.exe"));
        assert_eq!(ytmd.kind, PlayerKind::YoutubeMusicApp);
        assert_eq!(ytmd.process_name, "ytmdesktop.exe");

        let hyphen = classify_app("", Some("YouTube-Music.exe"));
        assert_eq!(hyphen.kind, PlayerKind::YoutubeMusicApp);
        assert_eq!(hyphen.process_name, "YouTube-Music.exe");

        let ytm_word = classify_app("SomeVendor.YouTubeMusic", None);
        assert_eq!(ytm_word.kind, PlayerKind::YoutubeMusicApp);
    }

    #[test]
    fn classifies_browsers_and_chromium_pwas() {
        let chrome_pwa = classify_app("Chrome._crx_cinhimbnkkaeohfgghhklpknlkffjgod", None);
        assert_eq!(chrome_pwa.kind, PlayerKind::Browser);
        assert_eq!(chrome_pwa.display_name, "Chrome");
        assert_eq!(chrome_pwa.process_name, "chrome.exe");
        assert!(chrome_pwa.is_browser);
        assert_eq!(chrome_pwa.priority, 1);

        let edge_pwa = classify_app("MSEdge._crx_abc123", Some("MSEdge.exe"));
        assert_eq!(edge_pwa.kind, PlayerKind::Browser);
        assert_eq!(edge_pwa.display_name, "Edge");
        assert_eq!(edge_pwa.process_name, "MSEdge.exe");
        assert!(edge_pwa.is_browser);

        let edge_store = classify_app("Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe!App", None);
        assert_eq!(edge_store.kind, PlayerKind::Browser);
        assert_eq!(edge_store.display_name, "Edge");
        assert_eq!(edge_store.process_name, "msedge.exe");

        let brave_pwa = classify_app("Brave._crx_def456", None);
        assert_eq!(brave_pwa.kind, PlayerKind::Browser);
        assert_eq!(brave_pwa.display_name, "Brave");
        assert_eq!(brave_pwa.process_name, "brave.exe");

        let firefox = classify_app("Mozilla.Firefox_abc!App", Some("Firefox.exe"));
        assert_eq!(firefox.kind, PlayerKind::Browser);
        assert_eq!(firefox.display_name, "Firefox");
        assert_eq!(firefox.process_name, "Firefox.exe");

        for (exe, expected_display) in [
            ("opera.exe", "Opera"),
            ("vivaldi.exe", "Vivaldi"),
            ("arc.exe", "Arc"),
            ("zen.exe", "Zen"),
        ] {
            let c = classify_app("", Some(exe));
            assert_eq!(c.kind, PlayerKind::Browser);
            assert_eq!(c.display_name, expected_display);
            assert_eq!(c.process_name, exe);
            assert!(c.is_browser);
            assert_eq!(c.priority, 1);
        }
    }

    #[test]
    fn preserves_process_casing_for_browsers() {
        let c = classify_app("Chrome", Some("Chrome.EXE"));
        assert_eq!(c.kind, PlayerKind::Browser);
        assert_eq!(c.process_name, "Chrome.EXE");
    }

    #[test]
    fn avoids_short_browser_token_false_positives() {
        let search = classify_app("SearchApp.exe", None);
        assert_eq!(search.kind, PlayerKind::Other);
        assert!(!search.is_browser);

        let frozen = classify_app("FrozenPlayer.exe", None);
        assert_eq!(frozen.kind, PlayerKind::Other);
    }

    #[test]
    fn classifies_unknown_apps_with_fallback_display_name() {
        let by_proc = classify_app("CustomVendor.Media", Some("VLC.exe"));
        assert_eq!(by_proc.kind, PlayerKind::Other);
        assert_eq!(by_proc.display_name, "VLC");
        assert_eq!(by_proc.process_name, "VLC.exe");
        assert!(!by_proc.is_browser);
        assert_eq!(by_proc.priority, 0);

        let by_store_aumid = classify_app("Vendor.CoolPlayer_abc123!App", None);
        assert_eq!(by_store_aumid.kind, PlayerKind::Other);
        assert_eq!(by_store_aumid.display_name, "CoolPlayer");
        assert_eq!(by_store_aumid.process_name, "Vendor.CoolPlayer_abc123!App");

        let empty = classify_app("", None);
        assert_eq!(empty.kind, PlayerKind::Other);
        assert_eq!(empty.display_name, "Unknown");
    }

    #[test]
    fn detects_resolve_process_case_insensitively() {
        assert!(is_resolve_process("Resolve.exe"));
        assert!(is_resolve_process("resolve.exe"));
        assert!(is_resolve_process("RESOLVE.EXE"));
        assert!(is_resolve_process(
            r"C:\Program Files\Blackmagic Design\DaVinci Resolve\Resolve.exe"
        ));
        assert!(!is_resolve_process("notresolve.exe"));
        assert!(!is_resolve_process("resolve"));
        assert!(!is_resolve_process("spotify.exe"));
    }
}
