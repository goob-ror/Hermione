//! When to restart a crashed child, and how long to wait first.

use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct RestartPolicy {
    /// First wait after a crash; doubles on each crash in a row.
    pub initial_backoff: Duration,
    /// Longest wait between restarts.
    pub max_backoff: Duration,
    /// Give up after this many crashes inside `window`.
    pub max_crashes: usize,
    pub window: Duration,
}

impl Default for RestartPolicy {
    fn default() -> Self {
        Self {
            initial_backoff: Duration::from_secs(1),
            max_backoff: Duration::from_secs(30),
            max_crashes: 5,
            window: Duration::from_secs(60),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// Wait this long, then start the child again.
    Restart(Duration),
    /// Too many crashes too quickly: stop and report.
    GiveUp,
}

/// Tracks recent crashes of one child.
#[derive(Debug)]
pub struct CrashTracker {
    policy: RestartPolicy,
    crashes: Vec<Instant>,
}

impl CrashTracker {
    pub fn new(policy: RestartPolicy) -> Self {
        Self { policy, crashes: Vec::new() }
    }

    /// Records a crash at `now` and decides what to do next.
    pub fn on_crash(&mut self, now: Instant) -> Decision {
        let window = self.policy.window;
        self.crashes.retain(|t| now.duration_since(*t) < window);
        self.crashes.push(now);

        let count = self.crashes.len();
        if count > self.policy.max_crashes {
            return Decision::GiveUp;
        }
        // 1 s, 2 s, 4 s, ... capped.
        let factor = 1u32.checked_shl((count - 1) as u32).unwrap_or(u32::MAX);
        let wait = self.policy.initial_backoff.saturating_mul(factor);
        Decision::Restart(wait.min(self.policy.max_backoff))
    }

    /// A child that ran long enough is healthy again: forget its old crashes.
    pub fn on_healthy(&mut self) {
        self.crashes.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backs_off_exponentially_then_gives_up() {
        let mut t = CrashTracker::new(RestartPolicy::default());
        let start = Instant::now();
        let waits: Vec<Decision> = (0..6).map(|i| t.on_crash(start + Duration::from_millis(i * 10))).collect();
        assert_eq!(
            waits,
            vec![
                Decision::Restart(Duration::from_secs(1)),
                Decision::Restart(Duration::from_secs(2)),
                Decision::Restart(Duration::from_secs(4)),
                Decision::Restart(Duration::from_secs(8)),
                Decision::Restart(Duration::from_secs(16)),
                Decision::GiveUp,
            ]
        );
    }

    #[test]
    fn caps_the_wait() {
        let policy = RestartPolicy { max_crashes: 20, ..RestartPolicy::default() };
        let mut t = CrashTracker::new(policy);
        let start = Instant::now();
        let mut last = Decision::GiveUp;
        for i in 0..10 {
            last = t.on_crash(start + Duration::from_millis(i));
        }
        assert_eq!(last, Decision::Restart(Duration::from_secs(30)));
    }

    #[test]
    fn old_crashes_fall_out_of_the_window() {
        let mut t = CrashTracker::new(RestartPolicy::default());
        let start = Instant::now();
        for i in 0..5 {
            t.on_crash(start + Duration::from_millis(i));
        }
        // Two minutes later the earlier crashes no longer count.
        assert_eq!(t.on_crash(start + Duration::from_secs(120)), Decision::Restart(Duration::from_secs(1)));
    }

    #[test]
    fn healthy_run_resets() {
        let mut t = CrashTracker::new(RestartPolicy::default());
        let now = Instant::now();
        t.on_crash(now);
        t.on_crash(now);
        t.on_healthy();
        assert_eq!(t.on_crash(now), Decision::Restart(Duration::from_secs(1)));
    }
}
