//! hermione-supervisor: the root process of Hermione.
//!
//! Phase 0: runs one child (normally the core) and restarts it with backoff when it crashes.
//! Phase 1: job objects (Windows) / process groups (Linux) so stopping kills whole trees,
//!          and a local pipe the core uses to ask for more processes.
//! Phase 2: the sandbox: working directory, time and memory limits, scrubbed environment.
//!
//! Usage: hermione-supervisor [--healthy-after SECS] -- <program> [args...]

mod policy;

use policy::{CrashTracker, Decision, RestartPolicy};
use std::process::{Command, ExitCode};
use std::time::{Duration, Instant};

struct Args {
    program: String,
    args: Vec<String>,
    healthy_after: Duration,
}

fn parse_args(raw: &[String]) -> Result<Args, String> {
    let mut healthy_after = Duration::from_secs(30);
    let mut i = 0;
    while i < raw.len() {
        match raw[i].as_str() {
            "--" => {
                let rest = &raw[i + 1..];
                let (program, args) = rest.split_first().ok_or("missing program after --")?;
                return Ok(Args { program: program.clone(), args: args.to_vec(), healthy_after });
            }
            "--healthy-after" => {
                let v = raw.get(i + 1).ok_or("--healthy-after needs a number of seconds")?;
                healthy_after = Duration::from_secs(v.parse().map_err(|_| format!("not a number: {v}"))?);
                i += 2;
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Err("usage: hermione-supervisor [--healthy-after SECS] -- <program> [args...]".into())
}

fn log(msg: &str) {
    eprintln!("[supervisor] {msg}");
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let args = match parse_args(&raw) {
        Ok(a) => a,
        Err(e) => {
            log(&e);
            return ExitCode::from(2);
        }
    };

    let mut tracker = CrashTracker::new(RestartPolicy::default());
    loop {
        let started = Instant::now();
        log(&format!("starting {}", args.program));
        let status = match Command::new(&args.program).args(&args.args).status() {
            Ok(s) => s,
            Err(e) => {
                log(&format!("could not start {}: {e}", args.program));
                return ExitCode::from(1);
            }
        };

        if status.success() {
            log("child exited cleanly; stopping");
            return ExitCode::SUCCESS;
        }
        if started.elapsed() >= args.healthy_after {
            tracker.on_healthy();
        }
        match tracker.on_crash(Instant::now()) {
            Decision::Restart(wait) => {
                log(&format!("child failed ({status}); restarting in {}s", wait.as_secs()));
                std::thread::sleep(wait);
            }
            Decision::GiveUp => {
                log(&format!("child failed ({status}) too often; giving up"));
                return ExitCode::from(1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_program_and_args() {
        let a = parse_args(&s(&["--", "node", "src/main.ts"])).unwrap();
        assert_eq!(a.program, "node");
        assert_eq!(a.args, vec!["src/main.ts"]);
        assert_eq!(a.healthy_after, Duration::from_secs(30));
    }

    #[test]
    fn parses_healthy_after() {
        let a = parse_args(&s(&["--healthy-after", "5", "--", "x"])).unwrap();
        assert_eq!(a.healthy_after, Duration::from_secs(5));
    }

    #[test]
    fn rejects_missing_program() {
        assert!(parse_args(&s(&["--"])).is_err());
        assert!(parse_args(&s(&[])).is_err());
        assert!(parse_args(&s(&["--what"])).is_err());
    }
}
