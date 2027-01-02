//! Additional evidence for the editor. Nothing here creates a cut or an input to
//! Search+, WD, SigLIP or the montage planner.
use serde::{Deserialize, Serialize};

// Keep even the worst-case JSON representation below the 64 KiB header limit.
const LIMIT: usize = 256;
const MAX_RETURN_US: i64 = 350_000;
const MAX_TRANSITION_US: i64 = 2_000_000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Return,
    Transition,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub(super) struct Candidate {
    start_us: i64,
    end_us: i64,
    kind: Kind,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Review {
    pub id: String,
    version: u8,
    from_detector: bool,
    truncated: bool,
    candidates: Vec<Candidate>,
}

impl Review {
    pub fn contains(&self, start: i64, end: i64) -> bool {
        self.candidates
            .iter()
            .any(|c| (c.start_us, c.end_us) == (start, end))
    }

    pub fn valid(&self, first: i64, last: i64) -> bool {
        self.version == 1
            && uuid::Uuid::parse_str(&self.id).is_ok()
            && self.candidates.len() <= LIMIT
            && self.candidates.iter().all(|c| {
                c.start_us >= first
                    && c.start_us < c.end_us
                    && c.end_us <= last
                    && c.end_us - c.start_us
                        <= match c.kind {
                            Kind::Return => MAX_RETURN_US,
                            Kind::Transition => MAX_TRANSITION_US,
                        }
            })
            && self
                .candidates
                .windows(2)
                .all(|p| p[0].end_us <= p[1].start_us)
    }
}

#[derive(Default)]
pub(super) struct Tracker {
    previous: Option<f64>,
    previous_motion: f64,
    edge: Option<(i64, f64, f64, u8, bool)>,
    ramp: Option<(i64, f64, f64, u32)>,
    values: Vec<Candidate>,
    reserved: Vec<Candidate>,
    overflow: bool,
}

impl Tracker {
    /// Both decoders report source PTS, mean luma and mean absolute change in
    /// 8-bit levels. Follow two sharp edges with a similar before/after picture,
    /// independently of whether either detector kept a boundary. A sustained
    /// monotone ramp is only a possible dissolve, never an automatic split.
    pub fn push(&mut self, at: i64, luma: f64, motion: f64) -> Option<i64> {
        if at < 0 || self.overflow {
            return None;
        }
        let prior_motion = std::mem::replace(&mut self.previous_motion, motion);
        let previous = self.previous.replace(luma)?;
        let delta = luma - previous;
        let sharp = motion >= 24.0;
        if let Some((start, before, change, age, stable)) = self.edge.take()
            && at - start <= MAX_RETURN_US
            && age < 8
        {
            if sharp
                && (luma - before).abs() <= 9.0
                && motion.min(change) >= motion.max(change) * 0.60
            {
                let stored = self.record(start, at, Kind::Return);
                self.ramp = None;
                // Only fold isolated, near-identical returns into the FFmpeg
                // parent shot. Motion or a weak resemblance merits a marker
                // but cannot overturn an independently detected hard cut.
                return (stored
                    && stable
                    && (luma - before).abs() <= 1.0
                    && (motion - change).abs() <= 1.5
                    && delta.abs() >= 24.0)
                    .then_some(start);
            }
            if !sharp {
                self.edge = Some((start, before, change, age + 1, stable && motion <= 6.0));
            }
        }
        if sharp && prior_motion < 16.0 {
            self.edge = Some((at, previous, motion, 0, prior_motion <= 6.0));
        }
        let steady = !sharp && delta.abs() >= 1.0 && delta.abs() >= motion * 0.55;
        if let Some((start, before, direction, frames)) = self.ramp.take() {
            if steady && delta.signum() == direction {
                self.ramp = Some((start, before, direction, frames + 1));
                return None;
            }
            if frames >= 5
                && (previous - before).abs() >= 42.0
                && (100_000..=MAX_TRANSITION_US).contains(&(at - start))
            {
                self.record(start, at, Kind::Transition);
            }
        }
        if steady {
            self.ramp = Some((at, previous, delta.signum(), 1));
        }
        None
    }

    fn record(&mut self, start_us: i64, end_us: i64, kind: Kind) -> bool {
        if start_us >= end_us || self.values.last().is_some_and(|c| c.end_us > start_us) {
            return false;
        }
        if self.values.len() == LIMIT {
            self.overflow = true;
            return false;
        }
        self.values.push(Candidate {
            start_us,
            end_us,
            kind,
        });
        true
    }

    // The Python detector can compare the actual before/after pixels. Keep
    // every return it folded into the parent shot, even on a very busy clip.
    pub fn reserve_return(&mut self, start_us: i64, end_us: i64) -> bool {
        if self.reserved.len() >= LIMIT
            || start_us < 0
            || end_us <= start_us
            || end_us - start_us > MAX_RETURN_US
            || self.reserved.last().is_some_and(|v| v.end_us > start_us)
        {
            return false;
        }
        self.reserved.push(Candidate {
            start_us,
            end_us,
            kind: Kind::Return,
        });
        true
    }

    pub fn finish(mut self, end_us: i64, from_detector: bool) -> Review {
        if let Some(last) = self.previous {
            self.push(end_us, last, 0.0);
        }
        if !self.reserved.is_empty() {
            self.values.retain(|c| {
                !self
                    .reserved
                    .iter()
                    .any(|r| r.start_us < c.end_us && r.end_us > c.start_us)
            });
            let remaining = LIMIT - self.reserved.len();
            self.overflow |= self.values.len() > remaining;
            self.values.truncate(remaining);
            self.values.extend(self.reserved);
            self.values.sort_unstable_by_key(|c| c.start_us);
        }
        Review {
            id: uuid::Uuid::new_v4().to_string(),
            version: 1,
            from_detector,
            truncated: self.overflow,
            candidates: self.values,
        }
    }
}
