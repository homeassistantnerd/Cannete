use std::collections::HashMap;

pub const DEFAULT_STEP_MS: u32 = 16;

fn clamp_unit(value: f32) -> f32 {
    if value.is_nan() {
        0.0
    } else {
        value.clamp(0.0, 1.0)
    }
}

fn normalize_key(process_key: &str) -> String {
    process_key.to_lowercase()
}

pub fn compute_fade_steps(from: f32, to: f32, fade_ms: u32, step_ms: u32) -> Vec<f32> {
    let from = clamp_unit(from);
    let to = clamp_unit(to);

    if fade_ms == 0 || step_ms == 0 || (to - from).abs() < 0.001 {
        return vec![to];
    }

    let step_count = ((fade_ms as f32) / (step_ms as f32)).ceil().max(1.0) as usize;
    let delta = to - from;
    let mut steps = Vec::with_capacity(step_count);

    for i in 1..=step_count {
        if i == step_count {
            steps.push(to);
        } else {
            let t = (i as f32) / (step_count as f32);
            // Ease-out cubic responds promptly on ducking and settles gently.
            let eased = 1.0 - (1.0 - t).powi(3);
            steps.push(clamp_unit(from + delta * eased));
        }
    }

    steps
}

#[derive(Debug, Clone)]
struct ProcessVolumeState {
    process_name: String,
    baseline: f32,
    current: f32,
    is_ducked: bool,
    generation: u64,
}

#[derive(Debug, Default)]
pub struct VolumeFadeTracker {
    states: HashMap<String, ProcessVolumeState>,
    next_gen: u64,
}

impl VolumeFadeTracker {
    pub fn new() -> Self {
        Self::default()
    }

    fn alloc_generation(&mut self) -> u64 {
        self.next_gen = self.next_gen.wrapping_add(1).max(1);
        self.next_gen
    }

    pub fn begin_duck(&mut self, process_key: &str, observed_volume: f32, factor: f32) -> (f32, f32, u64) {
        let key = normalize_key(process_key);
        let observed = clamp_unit(observed_volume);
        let factor = clamp_unit(factor);
        let generation = self.alloc_generation();

        let state = self.states.entry(key).or_insert_with(|| ProcessVolumeState {
            process_name: process_key.to_string(),
            baseline: observed,
            current: observed,
            is_ducked: false,
            generation: 0,
        });

        // Preserve original baseline while already ducked so mid-duck adjustments
        // always restore back to the user's pre-duck level.
        let from_current = if state.is_ducked {
            state.current
        } else {
            state.baseline = observed;
            state.current = observed;
            observed
        };

        state.is_ducked = true;
        state.generation = generation;
        let target = clamp_unit(state.baseline * factor);

        (from_current, target, generation)
    }

    pub fn begin_restore(&mut self, process_key: &str) -> Option<(f32, f32, u64)> {
        let key = normalize_key(process_key);
        let generation = self.alloc_generation();
        let state = self.states.get_mut(&key)?;
        if !state.is_ducked {
            return None;
        }

        state.is_ducked = false;
        state.generation = generation;
        Some((state.current, state.baseline, generation))
    }

    pub fn set_current(&mut self, process_key: &str, volume: f32, generation: u64) -> bool {
        let key = normalize_key(process_key);
        match self.states.get_mut(&key) {
            Some(state) if state.generation == generation => {
                state.current = clamp_unit(volume);
                true
            }
            _ => false,
        }
    }

    pub fn is_current_generation(&self, process_key: &str, generation: u64) -> bool {
        let key = normalize_key(process_key);
        self.states
            .get(&key)
            .is_some_and(|state| state.generation == generation)
    }

    pub fn is_ducked(&self, process_key: &str) -> bool {
        let key = normalize_key(process_key);
        self.states
            .get(&key)
            .is_some_and(|state| state.is_ducked)
    }

    pub fn current_volume(&self, process_key: &str) -> Option<f32> {
        let key = normalize_key(process_key);
        self.states.get(&key).map(|state| state.current)
    }

    pub fn baseline_volume(&self, process_key: &str) -> Option<f32> {
        let key = normalize_key(process_key);
        self.states.get(&key).map(|state| state.baseline)
    }

    pub fn ducked_processes(&self) -> Vec<(String, f32)> {
        let mut entries: Vec<(&String, &ProcessVolumeState)> = self
            .states
            .iter()
            .filter(|(_, state)| state.is_ducked)
            .collect();
        entries.sort_by_key(|(a, _)| *a);
        entries
            .into_iter()
            .map(|(_, state)| (state.process_name.clone(), state.baseline))
            .collect()
    }

    pub fn clear_ducked(&mut self, process_key: &str) -> Option<f32> {
        let key = normalize_key(process_key);
        if self.states.get(&key).is_some_and(|state| state.is_ducked) {
            self.states.remove(&key).map(|state| state.baseline)
        } else {
            None
        }
    }

    pub fn remove_if_restored(&mut self, process_key: &str, generation: u64) {
        let key = normalize_key(process_key);
        if self
            .states
            .get(&key)
            .is_some_and(|state| !state.is_ducked && state.generation == generation)
        {
            self.states.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_fade_steps_handles_immediate_and_tiny_deltas() {
        assert_eq!(compute_fade_steps(1.0, 0.2, 0, DEFAULT_STEP_MS), vec![0.2]);
        assert_eq!(compute_fade_steps(1.0, 0.2, 120, 0), vec![0.2]);
        assert_eq!(compute_fade_steps(0.5, 0.5005, 120, 16), vec![0.5005]);
    }

    #[test]
    fn compute_fade_steps_clamps_inputs() {
        assert_eq!(compute_fade_steps(-0.5, 1.5, 0, 16), vec![1.0]);
        assert_eq!(compute_fade_steps(f32::NAN, -0.2, 0, 16), vec![0.0]);

        let steps = compute_fade_steps(1.5, -0.5, 64, 16);
        assert_eq!(steps.len(), 4);
        assert!(steps.iter().all(|v| (0.0..=1.0).contains(v)));
        assert_eq!(*steps.last().unwrap(), 0.0);
    }

    #[test]
    fn compute_fade_steps_ease_out_cubic_is_monotonic() {
        let down = compute_fade_steps(1.0, 0.2, 120, DEFAULT_STEP_MS);
        assert_eq!(down.len(), 8);
        assert_eq!(*down.last().unwrap(), 0.2);
        // Ease-out cubic moves further in the first half than the second half.
        assert!(1.0 - down[0] > down[down.len() - 2] - down[down.len() - 1]);
        for pair in down.windows(2) {
            assert!(pair[0] >= pair[1]);
        }

        let up = compute_fade_steps(0.2, 0.8, 160, 16);
        assert_eq!(up.len(), 10);
        assert_eq!(*up.last().unwrap(), 0.8);
        for pair in up.windows(2) {
            assert!(pair[0] <= pair[1]);
        }
    }

    #[test]
    fn tracker_preserves_baseline_when_ducked_multiple_times() {
        let mut tracker = VolumeFadeTracker::new();

        let (from1, target1, gen1) = tracker.begin_duck("Spotify.exe", 0.8, 0.25);
        assert!((from1 - 0.8).abs() < 1e-6);
        assert!((target1 - 0.2).abs() < 1e-6);
        assert!(tracker.is_ducked("spotify.exe"));
        assert!((tracker.baseline_volume("SPOTIFY.EXE").unwrap() - 0.8).abs() < 1e-6);

        assert!(tracker.set_current("spotify.exe", 0.35, gen1));

        // Ducking again mid-duck (even with a different observed volume) keeps baseline 0.8.
        let (from2, target2, gen2) = tracker.begin_duck("spotify.exe", 0.3, 0.5);
        assert_ne!(gen1, gen2);
        assert!((from2 - 0.35).abs() < 1e-6);
        assert!((target2 - 0.4).abs() < 1e-6);
        assert!((tracker.baseline_volume("spotify.exe").unwrap() - 0.8).abs() < 1e-6);

        // Stale worker from gen1 is rejected and does not mutate current volume.
        assert!(!tracker.is_current_generation("spotify.exe", gen1));
        assert!(!tracker.set_current("spotify.exe", 0.2, gen1));
        assert!((tracker.current_volume("spotify.exe").unwrap() - 0.35).abs() < 1e-6);
    }

    #[test]
    fn tracker_handles_mid_fade_reversal_and_cleanup() {
        let mut tracker = VolumeFadeTracker::new();

        let (_, _, duck_gen) = tracker.begin_duck("applemusic.exe", 0.9, 0.2);
        assert!(tracker.set_current("applemusic.exe", 0.5, duck_gen));

        let (from, to, restore_gen) = tracker.begin_restore("APPLEMUSIC.EXE").unwrap();
        assert!((from - 0.5).abs() < 1e-6);
        assert!((to - 0.9).abs() < 1e-6);
        assert_ne!(duck_gen, restore_gen);
        assert!(!tracker.is_ducked("applemusic.exe"));
        assert!(tracker.begin_restore("applemusic.exe").is_none());

        // Duck worker thread wakes up and sees its generation was invalidated.
        assert!(!tracker.set_current("applemusic.exe", 0.18, duck_gen));
        assert!((tracker.current_volume("applemusic.exe").unwrap() - 0.5).abs() < 1e-6);

        // Stale generation cannot remove entry.
        tracker.remove_if_restored("applemusic.exe", duck_gen);
        assert!(tracker.current_volume("applemusic.exe").is_some());

        // Current restore generation completes and cleans up.
        assert!(tracker.set_current("applemusic.exe", 0.9, restore_gen));
        tracker.remove_if_restored("applemusic.exe", restore_gen);
        assert!(tracker.current_volume("applemusic.exe").is_none());
        assert!(tracker.baseline_volume("applemusic.exe").is_none());
    }

    #[test]
    fn tracker_tracks_ducked_processes_and_clear_ducked() {
        let mut tracker = VolumeFadeTracker::new();
        tracker.begin_duck("Spotify.exe", 0.8, 0.2);
        tracker.begin_duck("Chrome.exe", 0.6, 0.2);
        tracker.begin_duck("AppleMusic.exe", 1.0, 0.2);
        tracker.begin_restore("Chrome.exe");

        let ducked = tracker.ducked_processes();
        assert_eq!(ducked.len(), 2);
        assert_eq!(ducked[0], ("AppleMusic.exe".to_string(), 1.0));
        assert_eq!(ducked[1], ("Spotify.exe".to_string(), 0.8));

        // clear_ducked on already-restored process returns None and leaves entry untouched.
        assert!(tracker.clear_ducked("Chrome.exe").is_none());
        assert!(tracker.current_volume("Chrome.exe").is_some());

        // clear_ducked on ducked process returns baseline and invalidates generation.
        let (_, _, gen_spotify) = tracker.begin_duck("Spotify.exe", 0.2, 0.1);
        assert_eq!(tracker.clear_ducked("spotify.exe"), Some(0.8));
        assert!(!tracker.is_ducked("spotify.exe"));
        assert!(!tracker.is_current_generation("spotify.exe", gen_spotify));
        assert_eq!(tracker.ducked_processes().len(), 1);
    }

    #[test]
    fn tracker_does_not_reuse_generation_after_remove() {
        let mut tracker = VolumeFadeTracker::new();
        let (_, _, gen1) = tracker.begin_duck("spotify.exe", 0.8, 0.2);
        let (_, _, rgen1) = tracker.begin_restore("spotify.exe").unwrap();
        tracker.remove_if_restored("spotify.exe", rgen1);

        let (_, _, gen2) = tracker.begin_duck("spotify.exe", 0.7, 0.2);
        assert_ne!(gen1, gen2);
        assert_ne!(rgen1, gen2);
        assert!(!tracker.is_current_generation("spotify.exe", gen1));
    }
}
