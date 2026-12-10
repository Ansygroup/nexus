//! ADR-046: the lifecycle rules for a per-project container that stays up.
//!
//! The measurement lives in `tools/agentverse/lifecycle.py` and runs on the free runner, because this sandbox has
//! no Docker daemon. This module holds the part that has to be true regardless of the daemon: which state changes
//! are legal, which containers a reaper may stop, and the flag that decides whether any of it is reachable.
//!
//! Two rules from the measurements drive the shape:
//! - a `stop` + `start` keeps the same container id and the same mount, so "restart" is a state change on one row,
//!   never a new row (a new row would be a second mount of the same workspace);
//! - `exec` on a stopped container fails at the daemon (measured: rc=1), so the core must not treat "we created it"
//!   as "it is running". State is read from the row and checked before anything is executed.
//!
//! The routes that use this land in the next slice; they are mounted only when `NEXUS_CONTAINER_LIFECYCLE=1`, and
//! that flag refuses to boot without a Docker daemon.
#![allow(dead_code)] // the routes arrive in the next slice; the rules and their tests arrive here first.

use std::time::Duration;

/// Fail-closed switch, the same shape as `NEXUS_DOCKER_DISPATCH`: absent or anything but "1" means off.
pub const FLAG: &str = "NEXUS_CONTAINER_LIFECYCLE";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Created,
    Running,
    Stopped,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Created => "created",
            State::Running => "running",
            State::Stopped => "stopped",
        }
    }

    pub fn parse(s: &str) -> Option<State> {
        match s {
            "created" => Some(State::Created),
            "running" => Some(State::Running),
            "stopped" => Some(State::Stopped),
            _ => None,
        }
    }

    /// `created -> running` and `stopped -> running` are both a start: a stopped container keeps its id and its
    /// mount, so restarting it is the same row coming back to `running`.
    pub fn can_start(self) -> bool {
        matches!(self, State::Created | State::Stopped)
    }

    /// Only a running container can be stopped, by the reaper or by a person. Stopping a stopped container is a
    /// no-op the caller should not be told succeeded.
    pub fn can_stop(self) -> bool {
        matches!(self, State::Running)
    }

    /// The one place a transition is allowed to happen, so an illegal move is refused by name rather than written.
    pub fn transition(self, next: State) -> Result<State, String> {
        match (self, next) {
            (State::Created, State::Running) | (State::Stopped, State::Running) => Ok(State::Running),
            (State::Running, State::Stopped) => Ok(State::Stopped),
            (from, to) => Err(format!("illegal container transition {} -> {}", from.as_str(), to.as_str())),
        }
    }
}

/// Idle TTL: a container nobody has used for this long is stopped, not deleted. The workspace is untouched, so the
/// next open restarts the same container id with the same mount (measured: stop/start 1.33 s, same id).
#[derive(Debug, Clone, Copy)]
pub struct Reaper {
    pub ttl: Duration,
}

impl Reaper {
    pub fn from_env() -> Reaper {
        let secs = std::env::var("NEXUS_CONTAINER_IDLE_TTL_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(900);
        Reaper { ttl: Duration::from_secs(secs) }
    }

    /// Whether this row is due. A container that is not running is never due: stopping it again would be a lie
    /// about what happened, and it would hide a stopped container from the "why is my terminal dead" question.
    pub fn due(&self, state: State, idle_for: Duration) -> bool {
        state == State::Running && idle_for >= self.ttl
    }
}

pub fn flag_on() -> bool {
    std::env::var(FLAG).map(|v| v == "1").unwrap_or(false)
}

/// Fail-closed boot check. Returns the reason the flag cannot be honoured, or None when the flag is off.
/// `docker_ok` is passed in so the rule can be tested without a daemon.
pub fn boot_check(flag: bool, docker_ok: bool) -> Result<(), String> {
    if !flag {
        return Ok(());
    }
    if !docker_ok {
        return Err(format!("{}=1 needs a Docker daemon: the lifecycle routes create real containers", FLAG));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_created_container_can_start_and_a_running_one_can_stop() {
        assert!(State::Created.can_start());
        assert!(State::Running.can_stop());
        assert_eq!(State::Created.transition(State::Running).unwrap(), State::Running);
        assert_eq!(State::Running.transition(State::Stopped).unwrap(), State::Stopped);
    }

    #[test]
    fn a_stopped_container_comes_back_by_starting_the_same_row() {
        assert!(State::Stopped.can_start());
        assert_eq!(State::Stopped.transition(State::Running).unwrap(), State::Running);
    }

    #[test]
    fn illegal_transitions_are_refused_by_name() {
        assert!(State::Created.transition(State::Stopped).is_err());
        assert!(State::Running.transition(State::Created).is_err());
        assert!(State::Stopped.transition(State::Created).is_err());
        let e = State::Created.transition(State::Stopped).unwrap_err();
        assert!(e.contains("created -> stopped"), "{}", e);
    }

    #[test]
    fn stopping_a_stopped_container_is_not_a_transition() {
        assert!(!State::Stopped.can_stop());
        assert!(State::Stopped.transition(State::Stopped).is_err());
    }

    #[test]
    fn the_reaper_only_takes_running_containers_past_the_ttl() {
        let r = Reaper { ttl: Duration::from_secs(900) };
        assert!(!r.due(State::Running, Duration::from_secs(899)));
        assert!(r.due(State::Running, Duration::from_secs(900)));
        assert!(r.due(State::Running, Duration::from_secs(10_000)));
        assert!(!r.due(State::Stopped, Duration::from_secs(10_000)));
        assert!(!r.due(State::Created, Duration::from_secs(10_000)));
    }

    #[test]
    fn the_ttl_defaults_to_fifteen_minutes_and_ignores_junk() {
        std::env::remove_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS");
        assert_eq!(Reaper::from_env().ttl, Duration::from_secs(900));
        std::env::set_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS", "0");
        assert_eq!(Reaper::from_env().ttl, Duration::from_secs(900));
        std::env::set_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS", "60");
        assert_eq!(Reaper::from_env().ttl, Duration::from_secs(60));
        std::env::remove_var("NEXUS_CONTAINER_IDLE_TTL_SECONDS");
    }

    #[test]
    fn the_flag_is_closed_unless_it_is_exactly_one() {
        std::env::remove_var(FLAG);
        assert!(!flag_on());
        for v in ["0", "true", "yes", ""] {
            std::env::set_var(FLAG, v);
            assert!(!flag_on(), "{:?} must not open the routes", v);
        }
        std::env::set_var(FLAG, "1");
        assert!(flag_on());
        std::env::remove_var(FLAG);
    }

    #[test]
    fn the_boot_check_refuses_the_flag_without_a_daemon_and_allows_it_off() {
        assert!(boot_check(false, false).is_ok(), "flag off: nothing to check, the routes do not exist");
        assert!(boot_check(false, true).is_ok());
        let e = boot_check(true, false).unwrap_err();
        assert!(e.contains("Docker daemon"), "{}", e);
        assert!(boot_check(true, true).is_ok());
    }
}
