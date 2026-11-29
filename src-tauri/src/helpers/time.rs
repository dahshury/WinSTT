//! Wall-clock helpers shared across the app.

use std::time::{SystemTime, UNIX_EPOCH};

/// Milliseconds since the Unix epoch. A clock set before 1970 reads as `0`; a value past
/// `u64::MAX` ms (year ~584 million) saturates.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Whole seconds since the Unix epoch (the history tables' timestamp unit). A clock set
/// before 1970 reads as `0`.
pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use super::{now_ms, now_secs};

    #[test]
    fn now_ms_is_after_2020_and_monotone_enough() {
        let a = now_ms();
        let b = now_ms();
        assert!(a > 1_577_836_800_000, "clock reads {a}");
        assert!(b >= a);
    }

    #[test]
    fn now_secs_agrees_with_now_ms() {
        let ms = now_ms();
        let secs = now_secs();
        assert!((secs - i64::try_from(ms / 1000).unwrap()).abs() <= 1);
    }
}
