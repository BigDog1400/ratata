//! Product Analytics Query Engine: Overview, Trends, Acquisition, Funnels, and Retention.

pub mod acquisition;
pub mod funnels;
pub mod overview;
pub mod retention;
pub mod trends;

use crate::error::StorageError;
use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone, Utc};
use ratata_core::{
    match_property_filter, populate_missing_initial_properties, populate_os_aliases, CohortId,
    GroupId, GroupTypeIndex, PersonId, ProjectId, PropertyFilter, PropertyFilterType, PropertyMap,
    PropertyOperator,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MILLIS_PER_DAY: i64 = 86_400_000;

/// Inclusive UTC millisecond date range `[from_ms, to_ms]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DateRange {
    pub from_ms: i64,
    pub to_ms: i64,
}

impl DateRange {
    /// Creates a new validated `[from_ms, to_ms]` range.
    pub fn new(from_ms: i64, to_ms: i64) -> Result<Self, StorageError> {
        if from_ms > to_ms {
            return Err(StorageError::InvalidInput(format!(
                "invalid date range: from_ms ({from_ms}) > to_ms ({to_ms})"
            )));
        }
        Ok(Self { from_ms, to_ms })
    }

    /// Defaults to the last 30 UTC days (`[now - 29d, now]`).
    pub fn last_30_days(now: DateTime<Utc>) -> Self {
        let to_ms = now.timestamp_millis();
        let from_ms = to_ms.saturating_sub(29 * MILLIS_PER_DAY);
        Self { from_ms, to_ms }
    }

    pub fn from_day_str(self) -> String {
        day_str_from_ms(self.from_ms)
    }

    pub fn to_day_str(self) -> String {
        day_str_from_ms(self.to_ms)
    }

    pub fn from_day_epoch(self) -> i64 {
        self.from_ms.div_euclid(MILLIS_PER_DAY)
    }

    pub fn to_day_epoch(self) -> i64 {
        self.to_ms.div_euclid(MILLIS_PER_DAY)
    }
}

/// Calendar bucket granularity (UTC).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeInterval {
    #[default]
    Day,
    Week,
    Month,
}

/// Scope of an analytics property filter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnalyticsFilterScope {
    #[default]
    Event,
    Person,
    Group,
    Cohort,
}

/// Breakdown dimension type for Trends & Funnels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BreakdownType {
    #[default]
    Event,
    Person,
    Group,
    Cohort,
}

/// Analytics property/cohort filter reusing `ratata_core::PropertyOperator` semantics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AnalyticsPropertyFilter {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default)]
    pub operator: PropertyOperator,
    #[serde(rename = "type", default)]
    pub scope: AnalyticsFilterScope,
    #[serde(default)]
    pub negation: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_type_index: Option<GroupTypeIndex>,
}

impl AnalyticsPropertyFilter {
    pub(crate) fn as_core_filter(&self) -> PropertyFilter {
        PropertyFilter {
            key: self.key.clone(),
            value: self.value.clone(),
            operator: self.operator,
            filter_type: match self.scope {
                AnalyticsFilterScope::Event | AnalyticsFilterScope::Person => {
                    PropertyFilterType::Person
                }
                AnalyticsFilterScope::Group => PropertyFilterType::Group,
                AnalyticsFilterScope::Cohort => PropertyFilterType::Cohort,
            },
            negation: self.negation,
            group_type_index: self.group_type_index,
        }
    }

    pub(crate) fn extract_cohort_id(&self) -> Option<CohortId> {
        if let Some(ref val) = self.value {
            if let Some(id) = val.as_i64() {
                return Some(id);
            }
            if let Some(s) = val.as_str() {
                if let Ok(id) = s.trim().parse::<CohortId>() {
                    return Some(id);
                }
            }
        }
        self.key.trim().parse::<CohortId>().ok()
    }
}

/// Formats UTC epoch milliseconds as `"YYYY-MM-DD"`.
pub fn day_str_from_ms(ts_ms: i64) -> String {
    DateTime::from_timestamp_millis(ts_ms)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .format("%Y-%m-%d")
        .to_string()
}

/// Formats a UTC `day_epoch` (`floor(ts_ms / 86_400_000)`) as `"YYYY-MM-DD"`.
pub fn day_str_from_epoch(day_epoch: i64) -> String {
    day_str_from_ms(day_epoch.saturating_mul(MILLIS_PER_DAY))
}

/// Computes the deterministic integer calendar bucket index for `ts_ms` (UTC).
///
/// - `Day`: `ts_ms.div_euclid(86_400_000)`
/// - `Week`: Monday-start UTC week index (`0` = week of 1970-01-05)
/// - `Month`: `year * 12 + (month - 1)`
pub fn bucket_for_ts(interval: TimeInterval, ts_ms: i64) -> i64 {
    match interval {
        TimeInterval::Day => ts_ms.div_euclid(MILLIS_PER_DAY),
        TimeInterval::Week => {
            // Pure integer Monday-start UTC week index (`1970-01-05` is Monday = day_epoch 4).
            // Exact across all of `[MIN_UTC, MAX_UTC]` AND strictly monotonic / bucket-contained
            // across the full `i64::MIN..=i64::MAX` range with zero `NaiveDate` range limits.
            let day_epoch = ts_ms.div_euclid(MILLIS_PER_DAY);
            (day_epoch - 4).div_euclid(7)
        }
        TimeInterval::Month => {
            let date = DateTime::from_timestamp_millis(ts_ms)
                .unwrap_or(if ts_ms >= 0 {
                    DateTime::<Utc>::MAX_UTC
                } else {
                    DateTime::<Utc>::MIN_UTC
                })
                .date_naive();
            i64::from(date.year()) * 12 + i64::from(date.month() - 1)
        }
    }
}

/// Formats a calendar bucket index as a human-readable UTC label (`YYYY-MM-DD` or `YYYY-MM`).
pub fn bucket_label(interval: TimeInterval, bucket: i64) -> String {
    match interval {
        TimeInterval::Day => day_str_from_epoch(bucket),
        TimeInterval::Week => {
            let epoch_mon = NaiveDate::from_ymd_opt(1970, 1, 5).expect("valid date");
            let monday = bucket
                .checked_mul(7)
                .and_then(Duration::try_days)
                .and_then(|d| epoch_mon.checked_add_signed(d))
                .unwrap_or(if bucket >= 0 {
                    NaiveDate::MAX
                } else {
                    NaiveDate::MIN
                });
            monday.format("%Y-%m-%d").to_string()
        }
        TimeInterval::Month => {
            let year = bucket.div_euclid(12);
            let month = (bucket.rem_euclid(12) + 1) as u32;
            format!("{year:04}-{month:02}")
        }
    }
}

/// Returns the inclusive end timestamp (in UTC ms) of calendar `bucket`.
pub fn bucket_end_ms(interval: TimeInterval, bucket: i64) -> i64 {
    match interval {
        TimeInterval::Day => match bucket
            .checked_add(1)
            .and_then(|next_b| next_b.checked_mul(MILLIS_PER_DAY))
        {
            Some(next_start_ms) => next_start_ms.saturating_sub(1),
            None if bucket >= 0 => i64::MAX,
            None => i64::MIN,
        },
        TimeInterval::Week => match bucket
            .checked_add(1)
            .and_then(|next_b| next_b.checked_mul(7))
            .and_then(|days| days.checked_add(4))
            .and_then(|days| days.checked_mul(MILLIS_PER_DAY))
        {
            Some(next_start_ms) => next_start_ms.saturating_sub(1),
            None if bucket >= 0 => i64::MAX,
            None => i64::MIN,
        },
        TimeInterval::Month => {
            let Some(next_b) = bucket.checked_add(1) else {
                return i64::MAX;
            };
            let year_i64 = next_b.div_euclid(12);
            let month = (next_b.rem_euclid(12) + 1) as u32;
            let Some(date) = i32::try_from(year_i64)
                .ok()
                .and_then(|year| NaiveDate::from_ymd_opt(year, month, 1))
            else {
                return if year_i64 >= 0 { i64::MAX } else { i64::MIN };
            };
            let dt = Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0).expect("midnight"));
            dt.timestamp_millis().saturating_sub(1)
        }
    }
}

/// Enumerates all contiguous calendar buckets covering `[from_ms, to_ms]`.
pub fn enumerate_buckets(interval: TimeInterval, from_ms: i64, to_ms: i64) -> Vec<i64> {
    if from_ms > to_ms {
        return Vec::new();
    }
    let start = bucket_for_ts(interval, from_ms);
    let end = bucket_for_ts(interval, to_ms);
    (start..=end).collect()
}

/// Computes exact R-7 linear interpolation percentile on a pre-sorted slice of finite `f64` values.
///
/// Formula: `pos = p * (n - 1)`, `lo = floor(pos)`, `hi = ceil(pos)`,
/// `v[lo] + (pos - lo) * (v[hi] - v[lo])`.
pub fn percentile_r7(sorted: &[f64], p: f64) -> Option<f64> {
    let n = sorted.len();
    if n == 0 {
        return None;
    }
    if n == 1 {
        return Some(sorted[0]);
    }
    let pos = p.clamp(0.0, 1.0) * ((n - 1) as f64);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        Some(sorted[lo])
    } else {
        Some(sorted[lo] + (pos - lo as f64) * (sorted[hi] - sorted[lo]))
    }
}

/// Precomputed filter evaluation plan separating `core.db` person/cohort/group predicates
/// from per-event `props_zstd` predicates so Zstd decompression is skipped whenever possible.
pub(crate) struct PrecomputedFilterPlan {
    /// If `Some(set)`, only events whose `person_id` is in `set` can pass.
    pub(crate) allowed_persons: Option<HashSet<PersonId>>,
    /// Per-group-type-index allowed group IDs (`gti -> allowed_group_ids`).
    pub(crate) allowed_groups: HashMap<GroupTypeIndex, HashSet<GroupId>>,
    /// Event-property filters requiring `props_zstd` inspection.
    pub(crate) event_filters: Vec<PropertyFilter>,
}

impl PrecomputedFilterPlan {
    pub(crate) fn build(
        conn: &Connection,
        project_id: ProjectId,
        filters: &[AnalyticsPropertyFilter],
        now: DateTime<Utc>,
    ) -> Result<Self, StorageError> {
        let mut person_filters = Vec::new();
        let mut cohort_filters = Vec::new();
        let mut group_filters: HashMap<GroupTypeIndex, Vec<PropertyFilter>> = HashMap::new();
        let mut event_filters = Vec::new();

        for f in filters {
            match f.scope {
                AnalyticsFilterScope::Event => event_filters.push(f.as_core_filter()),
                AnalyticsFilterScope::Person => person_filters.push(f.as_core_filter()),
                AnalyticsFilterScope::Cohort => cohort_filters.push(f.clone()),
                AnalyticsFilterScope::Group => {
                    let gti = f.group_type_index.unwrap_or(0);
                    group_filters
                        .entry(gti)
                        .or_default()
                        .push(f.as_core_filter());
                }
            }
        }

        let mut allowed_persons: Option<HashSet<PersonId>> = None;

        // Evaluate person property filters against core.db.persons
        if !person_filters.is_empty() {
            let mut matched = HashSet::new();
            let mut stmt =
                conn.prepare_cached("SELECT id, properties FROM persons WHERE project_id = ?1")?;
            let mut rows = stmt.query([project_id])?;
            while let Some(r) = rows.next()? {
                let pid: PersonId = r.get(0)?;
                let props_json: String = r.get(1)?;
                let mut props: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
                populate_os_aliases(&mut props);
                populate_missing_initial_properties(&mut props);
                if person_filters
                    .iter()
                    .all(|pf| match_property_filter(pf, &props, now))
                {
                    matched.insert(pid);
                }
            }
            allowed_persons = Some(matched);
        }

        // Evaluate cohort filters against core.db.cohort_memberships
        for cf in cohort_filters {
            let Some(cid) = cf.extract_cohort_id() else {
                allowed_persons = Some(HashSet::new());
                break;
            };
            let members: HashSet<PersonId> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT person_id FROM cohort_memberships
                     WHERE project_id = ?1 AND cohort_id = ?2",
                )?;
                let set = stmt
                    .query_map(params![project_id, cid], |r| r.get(0))?
                    .collect::<Result<HashSet<_>, _>>()?;
                set
            };
            let is_negated = cf.negation
                ^ matches!(
                    cf.operator,
                    PropertyOperator::IsNot | PropertyOperator::NotIn
                );
            if is_negated {
                let base = match allowed_persons {
                    Some(existing) => existing,
                    None => {
                        let mut stmt =
                            conn.prepare_cached("SELECT id FROM persons WHERE project_id = ?1")?;
                        let set = stmt
                            .query_map([project_id], |r| r.get(0))?
                            .collect::<Result<HashSet<_>, _>>()?;
                        set
                    }
                };
                allowed_persons = Some(
                    base.into_iter()
                        .filter(|pid| !members.contains(pid))
                        .collect(),
                );
            } else {
                allowed_persons = Some(match allowed_persons {
                    Some(mut existing) => {
                        existing.retain(|pid| members.contains(pid));
                        existing
                    }
                    None => members,
                });
            }
        }

        // Evaluate group property filters against core.db.groups
        let mut allowed_groups: HashMap<GroupTypeIndex, HashSet<GroupId>> = HashMap::new();
        for (gti, gfilters) in group_filters {
            let mut matched = HashSet::new();
            let mut stmt = conn.prepare_cached(
                "SELECT id, properties FROM groups WHERE project_id = ?1 AND group_type_index = ?2",
            )?;
            let mut rows = stmt.query(params![project_id, i64::from(gti)])?;
            while let Some(r) = rows.next()? {
                let gid: GroupId = r.get(0)?;
                let props_json: String = r.get(1)?;
                let props: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
                if gfilters
                    .iter()
                    .all(|gf| match_property_filter(gf, &props, now))
                {
                    matched.insert(gid);
                }
            }
            allowed_groups.insert(gti, matched);
        }

        Ok(Self {
            allowed_persons,
            allowed_groups,
            event_filters,
        })
    }

    pub(crate) fn needs_props(&self) -> bool {
        !self.event_filters.is_empty()
    }

    pub(crate) fn needs_groups(&self) -> bool {
        !self.allowed_groups.is_empty()
    }

    pub(crate) fn matches_actor_and_groups(
        &self,
        person_id: PersonId,
        group_ids: &[Option<GroupId>; 5],
    ) -> bool {
        if let Some(ref allowed) = self.allowed_persons {
            if !allowed.contains(&person_id) {
                return false;
            }
        }
        for (&gti, allowed_gids) in &self.allowed_groups {
            let idx = usize::from(gti);
            if idx >= 5 {
                return false;
            }
            match group_ids[idx] {
                Some(gid) if allowed_gids.contains(&gid) => {}
                _ => return false,
            }
        }
        true
    }

    pub(crate) fn matches_event_props(&self, props: &PropertyMap, now: DateTime<Utc>) -> bool {
        self.event_filters
            .iter()
            .all(|f| match_property_filter(f, props, now))
    }
}

/// Converts a JSON property value into a canonical breakdown label string.
pub(crate) fn json_value_to_breakdown_label(val: Option<&Value>) -> String {
    match val {
        None | Some(Value::Null) => "(none)".to_owned(),
        Some(Value::String(s)) if s.is_empty() => "(none)".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
    }
}

/// Preloaded lookup tables for Person / Group / Cohort breakdowns.
pub(crate) enum BreakdownLookup {
    Event(String),
    Person(HashMap<PersonId, String>),
    Group(GroupTypeIndex, HashMap<GroupId, String>),
    Cohort(String, HashSet<PersonId>),
}

impl BreakdownLookup {
    pub(crate) fn build(
        conn: &Connection,
        project_id: ProjectId,
        breakdown_key: &str,
        breakdown_type: BreakdownType,
        group_type_index: Option<GroupTypeIndex>,
    ) -> Result<Self, StorageError> {
        match breakdown_type {
            BreakdownType::Event => Ok(Self::Event(breakdown_key.to_owned())),
            BreakdownType::Person => {
                let mut map = HashMap::new();
                let mut stmt = conn
                    .prepare_cached("SELECT id, properties FROM persons WHERE project_id = ?1")?;
                let mut rows = stmt.query([project_id])?;
                while let Some(r) = rows.next()? {
                    let pid: PersonId = r.get(0)?;
                    let props_json: String = r.get(1)?;
                    let mut props: PropertyMap =
                        serde_json::from_str(&props_json).unwrap_or_default();
                    populate_os_aliases(&mut props);
                    populate_missing_initial_properties(&mut props);
                    let label = json_value_to_breakdown_label(props.get(breakdown_key));
                    map.insert(pid, label);
                }
                Ok(Self::Person(map))
            }
            BreakdownType::Group => {
                let gti = group_type_index.unwrap_or(0);
                let mut map = HashMap::new();
                let mut stmt = conn.prepare_cached(
                    "SELECT id, properties FROM groups WHERE project_id = ?1 AND group_type_index = ?2",
                )?;
                let mut rows = stmt.query(params![project_id, i64::from(gti)])?;
                while let Some(r) = rows.next()? {
                    let gid: GroupId = r.get(0)?;
                    let props_json: String = r.get(1)?;
                    let props: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
                    let label = json_value_to_breakdown_label(props.get(breakdown_key));
                    map.insert(gid, label);
                }
                Ok(Self::Group(gti, map))
            }
            BreakdownType::Cohort => {
                let cid = breakdown_key.trim().parse::<CohortId>().map_err(|_| {
                    StorageError::InvalidInput(format!(
                        "cohort breakdown key must be a numeric cohort ID, got '{breakdown_key}'"
                    ))
                })?;
                let mut stmt = conn.prepare_cached(
                    "SELECT person_id FROM cohort_memberships
                     WHERE project_id = ?1 AND cohort_id = ?2",
                )?;
                let members: HashSet<PersonId> = stmt
                    .query_map(params![project_id, cid], |r| r.get(0))?
                    .collect::<Result<HashSet<_>, _>>()?;
                Ok(Self::Cohort(format!("cohort:{cid}"), members))
            }
        }
    }

    pub(crate) fn needs_props(&self) -> bool {
        matches!(self, Self::Event(_))
    }

    pub(crate) fn needs_groups(&self) -> bool {
        matches!(self, Self::Group(_, _))
    }

    pub(crate) fn resolve(
        &self,
        person_id: PersonId,
        group_ids: &[Option<GroupId>; 5],
        props: Option<&PropertyMap>,
    ) -> String {
        match self {
            Self::Event(key) => json_value_to_breakdown_label(props.and_then(|p| p.get(key))),
            Self::Person(map) => map
                .get(&person_id)
                .cloned()
                .unwrap_or_else(|| "(none)".to_owned()),
            Self::Group(gti, map) => group_ids
                .get(usize::from(*gti))
                .and_then(|g| *g)
                .and_then(|gid| map.get(&gid).cloned())
                .unwrap_or_else(|| "(none)".to_owned()),
            Self::Cohort(label, members) => {
                if members.contains(&person_id) {
                    label.clone()
                } else {
                    "not_in_cohort".to_owned()
                }
            }
        }
    }
}

/// Dense backing ID cap for [`PersonBitset`] (max `62_500 * 8 B = 500 KiB`).
/// IDs `< 0` or `>= DENSE_BITSET_ID_CAP` spill seamlessly into a sparse `HashSet<i64>`.
pub(crate) const DENSE_BITSET_ID_CAP: usize = 4_000_000;

/// Allocation-frugal, lazy-growing set of `PersonId`s with O(1) bit operations for dense IDs
/// and transparent overflow handling for negative or large synthetic IDs.
#[derive(Default)]
pub(crate) struct PersonBitset {
    words: Vec<u64>,
    dense_len: u64,
    overflow: HashSet<i64>,
}

impl PersonBitset {
    #[inline]
    pub(crate) fn insert(&mut self, id: i64) -> bool {
        if let Ok(uid) = usize::try_from(id) {
            if uid < DENSE_BITSET_ID_CAP {
                let w = uid >> 6;
                let bit = 1u64 << (uid & 63);
                if w >= self.words.len() {
                    let max_words = DENSE_BITSET_ID_CAP.div_ceil(64);
                    let new_len = (w + 1).next_power_of_two().min(max_words).max(w + 1);
                    self.words.resize(new_len, 0);
                }
                if (self.words[w] & bit) == 0 {
                    self.words[w] |= bit;
                    self.dense_len += 1;
                    return true;
                } else {
                    return false;
                }
            }
        }
        self.overflow.insert(id)
    }

    #[inline]
    pub(crate) fn contains(&self, id: i64) -> bool {
        if let Ok(uid) = usize::try_from(id) {
            if uid < DENSE_BITSET_ID_CAP {
                let w = uid >> 6;
                return w < self.words.len() && (self.words[w] & (1u64 << (uid & 63))) != 0;
            }
        }
        self.overflow.contains(&id)
    }

    #[inline]
    pub(crate) fn len(&self) -> u64 {
        self.dense_len + self.overflow.len() as u64
    }

    #[inline]
    pub(crate) fn is_empty(&self) -> bool {
        self.dense_len == 0 && self.overflow.is_empty()
    }
}

/// Number of `u64` words per `daily_person_bitmaps` chunk (`256 * 64 = 16,384` person IDs,
/// max `2,048` bytes per chunk).
pub(crate) const BITMAP_CHUNK_WORDS: usize = 256;
/// Number of distinct `person_id` bits covered by one `daily_person_bitmaps` chunk.
pub(crate) const BITMAP_CHUNK_BITS: i64 = (BITMAP_CHUNK_WORDS * 64) as i64;

/// Bijectively maps ANY `person_id: i64` (including negative and `> 4_000_000` IDs across
/// `i64::MIN..=i64::MAX`) to `(chunk_id, bit_idx)` with `bit_idx in 0..16_384`.
#[inline]
pub(crate) fn bitmap_chunk_and_bit(person_id: i64) -> (i64, usize) {
    let chunk_id = person_id.div_euclid(BITMAP_CHUNK_BITS);
    let bit_idx = person_id.rem_euclid(BITMAP_CHUNK_BITS) as usize;
    (chunk_id, bit_idx)
}

/// Bitwise-ORs a little-endian `daily_person_bitmaps.bitmap` blob into `dst` (panic-free for
/// any blob length, clamping excess words cleanly).
#[inline]
pub(crate) fn or_bitmap_blob_into(blob: &[u8], dst: &mut [u64; BITMAP_CHUNK_WORDS]) {
    let (words, rem) = blob.as_chunks::<8>();
    for (slot, raw) in dst.iter_mut().zip(words.iter()) {
        *slot |= u64::from_le_bytes(*raw);
    }
    if words.len() < BITMAP_CHUNK_WORDS && !rem.is_empty() {
        let mut tail = [0u8; 8];
        tail[..rem.len()].copy_from_slice(rem);
        dst[words.len()] |= u64::from_le_bytes(tail);
    }
}

/// Exact population count of a `daily_person_bitmaps.bitmap` blob (panic-free for any length).
#[inline]
pub(crate) fn bitmap_blob_count_ones(blob: &[u8]) -> u64 {
    let capped = &blob[..blob.len().min(BITMAP_CHUNK_WORDS * 8)];
    let (words, rem) = capped.as_chunks::<8>();
    let mut count = 0u64;
    for raw in words {
        count += u64::from(u64::from_le_bytes(*raw).count_ones());
    }
    for &b in rem {
        count += u64::from(b.count_ones());
    }
    count
}

/// Encodes `words` into a trimmed little-endian byte vector (`(last_nonzero + 1) * 8` bytes),
/// or returns `None` when all words are zero (caller deletes the empty chunk row).
pub(crate) fn encode_bitmap_words(words: &[u64; BITMAP_CHUNK_WORDS]) -> Option<Vec<u8>> {
    let last_nonzero = words.iter().rposition(|&w| w != 0)?;
    let mut out = Vec::with_capacity((last_nonzero + 1) * 8);
    for &w in &words[..=last_nonzero] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    Some(out)
}

/// Inserts `(project_id, day_epoch, person_id)` rows into `daily_person_rollups` and atomically
/// updates `daily_person_bitmaps` for every day that was NOT already marked dirty in
/// `daily_person_bitmap_dirty` prior to this transaction.
///
/// Days that were already dirty (e.g. from external/raw SQL mutations to `daily_person_rollups`)
/// remain marked dirty so readers transparently fall back to `daily_person_rollups` for them.
pub(crate) fn apply_person_rollup_inserts_with_bitmaps(
    tx: &Connection,
    person_rollups: &HashSet<(ProjectId, i64, PersonId)>,
) -> Result<(), StorageError> {
    if person_rollups.is_empty() {
        return Ok(());
    }

    let mut touched_days: HashSet<(ProjectId, i64)> = HashSet::new();
    for &(pid, day_epoch, _) in person_rollups {
        touched_days.insert((pid, day_epoch));
    }

    let mut clean_days: HashSet<(ProjectId, i64)> = HashSet::with_capacity(touched_days.len());
    {
        let mut check_dirty = tx.prepare_cached(
            "SELECT 1 FROM daily_person_bitmap_dirty WHERE project_id = ?1 AND day_epoch = ?2",
        )?;
        for &(pid, day_epoch) in &touched_days {
            let already_dirty = check_dirty
                .query_row(params![pid, day_epoch], |_| Ok(()))
                .optional()?
                .is_some();
            if !already_dirty {
                clean_days.insert((pid, day_epoch));
            }
        }
    }

    {
        let mut stmt = tx.prepare_cached(
            "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
             VALUES (?1, ?2, ?3)",
        )?;
        for &(pid, day_epoch, person_id) in person_rollups {
            stmt.execute(params![pid, day_epoch, person_id])?;
        }
    }

    if clean_days.is_empty() {
        return Ok(());
    }

    let mut chunk_bits: BTreeMap<(ProjectId, i64, i64), Vec<usize>> = BTreeMap::new();
    for &(pid, day_epoch, person_id) in person_rollups {
        if clean_days.contains(&(pid, day_epoch)) {
            let (chunk_id, bit_idx) = bitmap_chunk_and_bit(person_id);
            chunk_bits
                .entry((pid, day_epoch, chunk_id))
                .or_default()
                .push(bit_idx);
        }
    }

    {
        let mut sel_bm = tx.prepare_cached(
            "SELECT bitmap FROM daily_person_bitmaps
             WHERE project_id = ?1 AND day_epoch = ?2 AND chunk_id = ?3",
        )?;
        let mut upsert_bm = tx.prepare_cached(
            "INSERT INTO daily_person_bitmaps (project_id, day_epoch, chunk_id, bitmap)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(project_id, day_epoch, chunk_id)
             DO UPDATE SET bitmap = excluded.bitmap",
        )?;

        for ((pid, day_epoch, chunk_id), bits) in chunk_bits {
            let mut words = [0u64; BITMAP_CHUNK_WORDS];
            let existing: Option<Vec<u8>> = sel_bm
                .query_row(params![pid, day_epoch, chunk_id], |r| r.get(0))
                .optional()?;
            let mut changed = existing.is_none();
            if let Some(ref blob) = existing {
                or_bitmap_blob_into(blob, &mut words);
            }
            for bit_idx in bits {
                let w = bit_idx >> 6;
                let mask = 1u64 << (bit_idx & 63);
                if (words[w] & mask) == 0 {
                    words[w] |= mask;
                    changed = true;
                }
            }
            if changed {
                if let Some(encoded) = encode_bitmap_words(&words) {
                    upsert_bm.execute(params![pid, day_epoch, chunk_id, encoded.as_slice()])?;
                }
            }
        }
    }

    {
        let mut clear_dirty = tx.prepare_cached(
            "DELETE FROM daily_person_bitmap_dirty WHERE project_id = ?1 AND day_epoch = ?2",
        )?;
        for (pid, day_epoch) in clean_days {
            clear_dirty.execute(params![pid, day_epoch])?;
        }
    }

    Ok(())
}

/// Migrates `daily_person_rollups` AND `daily_person_bitmaps` atomically when merging
/// `secondary_person_id` into `primary_person_id` (preventing merge-day DAU double-counting
/// while preserving any pre-existing dirty-day flags).
pub(crate) fn migrate_person_rollup_bitmaps_for_merge(
    tx: &Connection,
    project_id: ProjectId,
    primary_person_id: PersonId,
    secondary_person_id: PersonId,
) -> Result<(), StorageError> {
    if primary_person_id == secondary_person_id {
        return Ok(());
    }

    let migrated_days: Vec<i64> = {
        let mut stmt = tx.prepare_cached(
            "SELECT day_epoch
             FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
             WHERE project_id = ?1 AND person_id = ?2",
        )?;
        let rows = stmt
            .query_map(params![project_id, secondary_person_id], |r| r.get(0))?
            .collect::<Result<Vec<i64>, _>>()?;
        rows
    };

    let mut clean_days: Vec<i64> = Vec::with_capacity(migrated_days.len());
    if !migrated_days.is_empty() {
        let mut check_dirty = tx.prepare_cached(
            "SELECT 1 FROM daily_person_bitmap_dirty WHERE project_id = ?1 AND day_epoch = ?2",
        )?;
        for &day_epoch in &migrated_days {
            let already_dirty = check_dirty
                .query_row(params![project_id, day_epoch], |_| Ok(()))
                .optional()?
                .is_some();
            if !already_dirty {
                clean_days.push(day_epoch);
            }
        }
    }

    tx.execute(
        "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
         SELECT project_id, day_epoch, ?1
         FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
         WHERE project_id = ?2 AND person_id = ?3",
        params![primary_person_id, project_id, secondary_person_id],
    )?;
    tx.execute(
        "DELETE FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
         WHERE project_id = ?1 AND person_id = ?2",
        params![project_id, secondary_person_id],
    )?;

    if clean_days.is_empty() {
        return Ok(());
    }

    let (sec_chunk, sec_bit) = bitmap_chunk_and_bit(secondary_person_id);
    let (pri_chunk, pri_bit) = bitmap_chunk_and_bit(primary_person_id);
    let sec_w = sec_bit >> 6;
    let sec_mask = 1u64 << (sec_bit & 63);
    let pri_w = pri_bit >> 6;
    let pri_mask = 1u64 << (pri_bit & 63);

    let mut sel_bm = tx.prepare_cached(
        "SELECT bitmap FROM daily_person_bitmaps
         WHERE project_id = ?1 AND day_epoch = ?2 AND chunk_id = ?3",
    )?;
    let mut upsert_bm = tx.prepare_cached(
        "INSERT INTO daily_person_bitmaps (project_id, day_epoch, chunk_id, bitmap)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(project_id, day_epoch, chunk_id)
         DO UPDATE SET bitmap = excluded.bitmap",
    )?;
    let mut del_bm = tx.prepare_cached(
        "DELETE FROM daily_person_bitmaps
         WHERE project_id = ?1 AND day_epoch = ?2 AND chunk_id = ?3",
    )?;
    let mut clear_dirty = tx.prepare_cached(
        "DELETE FROM daily_person_bitmap_dirty WHERE project_id = ?1 AND day_epoch = ?2",
    )?;

    for day_epoch in clean_days {
        if sec_chunk == pri_chunk {
            let mut words = [0u64; BITMAP_CHUNK_WORDS];
            if let Some(blob) = sel_bm
                .query_row(params![project_id, day_epoch, sec_chunk], |r| {
                    r.get::<_, Vec<u8>>(0)
                })
                .optional()?
            {
                or_bitmap_blob_into(&blob, &mut words);
            }
            words[sec_w] &= !sec_mask;
            words[pri_w] |= pri_mask;
            if let Some(encoded) = encode_bitmap_words(&words) {
                upsert_bm.execute(params![
                    project_id,
                    day_epoch,
                    sec_chunk,
                    encoded.as_slice()
                ])?;
            }
        } else {
            // 1. Clear secondary bit in secondary chunk (deleting chunk row if empty).
            if let Some(blob) = sel_bm
                .query_row(params![project_id, day_epoch, sec_chunk], |r| {
                    r.get::<_, Vec<u8>>(0)
                })
                .optional()?
            {
                let mut sec_words = [0u64; BITMAP_CHUNK_WORDS];
                or_bitmap_blob_into(&blob, &mut sec_words);
                sec_words[sec_w] &= !sec_mask;
                if let Some(encoded) = encode_bitmap_words(&sec_words) {
                    upsert_bm.execute(params![
                        project_id,
                        day_epoch,
                        sec_chunk,
                        encoded.as_slice()
                    ])?;
                } else {
                    del_bm.execute(params![project_id, day_epoch, sec_chunk])?;
                }
            }
            // 2. Set primary bit in primary chunk.
            let mut pri_words = [0u64; BITMAP_CHUNK_WORDS];
            if let Some(blob) = sel_bm
                .query_row(params![project_id, day_epoch, pri_chunk], |r| {
                    r.get::<_, Vec<u8>>(0)
                })
                .optional()?
            {
                or_bitmap_blob_into(&blob, &mut pri_words);
            }
            if (pri_words[pri_w] & pri_mask) == 0 {
                pri_words[pri_w] |= pri_mask;
                if let Some(encoded) = encode_bitmap_words(&pri_words) {
                    upsert_bm.execute(params![
                        project_id,
                        day_epoch,
                        pri_chunk,
                        encoded.as_slice()
                    ])?;
                }
            }
        }
        clear_dirty.execute(params![project_id, day_epoch])?;
    }

    Ok(())
}

/// Dense backing ID cap for [`DenseSlotMap`] (max `1_000_000 * 4 B = 4 MiB`; `~2 MiB` at 500k IDs).
/// IDs `< 0` or `>= DENSE_SLOT_ID_CAP` spill seamlessly into a sparse `HashMap<i64, u32>`.
pub(crate) const DENSE_SLOT_ID_CAP: usize = 1_000_000;
const EMPTY_SLOT: u32 = u32::MAX;

/// Hash-free dense `PersonId -> u32` slot index map with lazy growth and sparse overflow fallback.
#[derive(Default)]
pub(crate) struct DenseSlotMap {
    dense: Vec<u32>,
    overflow: HashMap<i64, u32>,
}

impl DenseSlotMap {
    #[inline]
    pub(crate) fn get(&self, id: i64) -> Option<usize> {
        if let Ok(uid) = usize::try_from(id) {
            if uid < self.dense.len() {
                let s = self.dense[uid];
                return (s != EMPTY_SLOT).then_some(s as usize);
            }
            if uid < DENSE_SLOT_ID_CAP {
                return None;
            }
        }
        self.overflow.get(&id).map(|&s| s as usize)
    }

    #[inline]
    pub(crate) fn insert(&mut self, id: i64, slot: u32) {
        debug_assert!(
            slot != EMPTY_SLOT,
            "DenseSlotMap slot collides with sentinel"
        );
        if let Ok(uid) = usize::try_from(id) {
            if uid < DENSE_SLOT_ID_CAP {
                if uid >= self.dense.len() {
                    let new_len = (uid + 1)
                        .next_power_of_two()
                        .min(DENSE_SLOT_ID_CAP)
                        .max(uid + 1);
                    self.dense.resize(new_len, EMPTY_SLOT);
                }
                self.dense[uid] = slot;
                return;
            }
        }
        self.overflow.insert(id, slot);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn person_bitset_handles_dense_boundary_and_overflow_ids() {
        let mut bs = PersonBitset::default();
        assert!(bs.is_empty());
        assert_eq!(bs.len(), 0);

        let ids = [
            0i64,
            1,
            63,
            64,
            127,
            128,
            (DENSE_BITSET_ID_CAP - 1) as i64,
            DENSE_BITSET_ID_CAP as i64,
            -5,
            i64::MIN,
            10_000_000,
            1i64 << 32,
            i64::MAX,
        ];
        for (i, &id) in ids.iter().enumerate() {
            assert!(!bs.contains(id));
            assert!(bs.insert(id), "first insert of {id} must return true");
            assert!(!bs.insert(id), "duplicate insert of {id} must return false");
            assert!(bs.contains(id));
            assert_eq!(bs.len(), (i + 1) as u64);
            assert!(!bs.is_empty());
        }
        assert!(!bs.contains(2));
        assert!(!bs.contains(-6));
        assert!(!bs.contains(10_000_001));
    }

    #[test]
    fn dense_slot_map_handles_dense_boundary_and_overflow_ids() {
        let mut map = DenseSlotMap::default();
        let entries = [
            (0i64, 0u32),
            (1, 1),
            (42, 2),
            ((DENSE_SLOT_ID_CAP - 1) as i64, 3),
            (DENSE_SLOT_ID_CAP as i64, 4),
            (-5, 5),
            (10_000_000, 6),
            (1i64 << 32, 7),
            (i64::MAX, 8),
        ];
        for &(id, slot) in &entries {
            assert_eq!(map.get(id), None);
            map.insert(id, slot);
            assert_eq!(map.get(id), Some(slot as usize));
        }
        // Uninserted neighbors remain None.
        assert_eq!(map.get(2), None);
        assert_eq!(map.get(41), None);
        assert_eq!(map.get(-6), None);
        assert_eq!(map.get(10_000_001), None);

        // Overwrite works in both dense and overflow paths.
        map.insert(42, 99);
        map.insert(-5, 100);
        map.insert(10_000_000, 101);
        map.insert(1i64 << 32, 102);
        assert_eq!(map.get(42), Some(99));
        assert_eq!(map.get(-5), Some(100));
        assert_eq!(map.get(10_000_000), Some(101));
        assert_eq!(map.get(1i64 << 32), Some(102));
    }

    #[test]
    fn bucket_week_formula_matches_weekday_subtraction_across_eras_and_leap_years() {
        let epoch_mon = NaiveDate::from_ymd_opt(1970, 1, 5).unwrap();
        let test_dates = [
            NaiveDate::from_ymd_opt(-100, 1, 1).unwrap(),
            NaiveDate::from_ymd_opt(0, 1, 1).unwrap(),
            NaiveDate::from_ymd_opt(1900, 2, 28).unwrap(),
            NaiveDate::from_ymd_opt(1900, 3, 1).unwrap(),
            NaiveDate::from_ymd_opt(1968, 2, 29).unwrap(),
            NaiveDate::from_ymd_opt(1969, 12, 28).unwrap(),
            NaiveDate::from_ymd_opt(1969, 12, 29).unwrap(),
            NaiveDate::from_ymd_opt(1969, 12, 31).unwrap(),
            NaiveDate::from_ymd_opt(1970, 1, 1).unwrap(),
            NaiveDate::from_ymd_opt(1970, 1, 4).unwrap(),
            NaiveDate::from_ymd_opt(1970, 1, 5).unwrap(),
            NaiveDate::from_ymd_opt(1970, 1, 11).unwrap(),
            NaiveDate::from_ymd_opt(1970, 1, 12).unwrap(),
            NaiveDate::from_ymd_opt(2000, 2, 29).unwrap(),
            NaiveDate::from_ymd_opt(2024, 2, 29).unwrap(),
            NaiveDate::from_ymd_opt(2026, 12, 21).unwrap(),
            NaiveDate::from_ymd_opt(9999, 12, 31).unwrap(),
        ];

        for date in test_dates {
            let dt = Utc.from_utc_datetime(&date.and_hms_opt(12, 34, 56).unwrap());
            let ts_ms = dt.timestamp_millis();
            let days_from_mon = i64::from(date.weekday().num_days_from_monday());
            let expected_monday = date - Duration::days(days_from_mon);
            let expected_bucket = (expected_monday - epoch_mon).num_days().div_euclid(7);

            let got_bucket = bucket_for_ts(TimeInterval::Week, ts_ms);
            assert_eq!(got_bucket, expected_bucket, "mismatch for {date}");
            assert_eq!(
                bucket_label(TimeInterval::Week, got_bucket),
                expected_monday.format("%Y-%m-%d").to_string(),
                "label mismatch for {date}"
            );
            let end_ms = bucket_end_ms(TimeInterval::Week, got_bucket);
            assert!(end_ms >= ts_ms, "end_ms < ts_ms for {date}");
            assert_eq!(bucket_for_ts(TimeInterval::Week, end_ms), got_bucket);
            assert_eq!(
                bucket_for_ts(TimeInterval::Week, end_ms + 1),
                got_bucket + 1
            );
        }
    }

    #[test]
    fn bucket_functions_are_panic_free_and_preserve_extreme_boundaries() {
        let min_utc_ms = DateTime::<Utc>::MIN_UTC.timestamp_millis();
        let max_utc_ms = DateTime::<Utc>::MAX_UTC.timestamp_millis();
        let ts_2026_ms = Utc
            .with_ymd_and_hms(2026, 1, 5, 12, 0, 0)
            .unwrap()
            .timestamp_millis();

        // Day: `bucket_end_ms` MUST preserve `i64::MAX` (never truncate to `i64::MAX - 1`).
        let day_b_max = bucket_for_ts(TimeInterval::Day, i64::MAX);
        assert_eq!(bucket_end_ms(TimeInterval::Day, day_b_max), i64::MAX);
        assert_eq!(
            bucket_end_ms(TimeInterval::Day, day_b_max.saturating_add(1)),
            i64::MAX
        );
        let day_b_min = bucket_for_ts(TimeInterval::Day, i64::MIN);
        assert_eq!(
            bucket_end_ms(TimeInterval::Day, day_b_min),
            -9_223_372_036_828_800_001
        );
        assert_eq!(
            bucket_for_ts(
                TimeInterval::Day,
                bucket_end_ms(TimeInterval::Day, day_b_min)
            ),
            day_b_min
        );
        assert_eq!(
            bucket_for_ts(
                TimeInterval::Day,
                bucket_end_ms(TimeInterval::Day, day_b_min) + 1
            ),
            day_b_min + 1
        );
        assert_eq!(
            bucket_end_ms(TimeInterval::Day, day_b_min.saturating_sub(1)),
            i64::MIN
        );

        // Week: pure integer Monday-start week arithmetic across ALL of `i64::MIN..=i64::MAX`.
        let week_b_max = bucket_for_ts(TimeInterval::Week, i64::MAX);
        assert_eq!(bucket_end_ms(TimeInterval::Week, week_b_max), i64::MAX);
        assert_eq!(
            bucket_end_ms(TimeInterval::Week, week_b_max.saturating_add(1)),
            i64::MAX
        );
        let week_b_min = bucket_for_ts(TimeInterval::Week, i64::MIN);
        let week_b_min_end = bucket_end_ms(TimeInterval::Week, week_b_min);
        assert_eq!(week_b_min_end, -9_223_372_036_828_800_001);
        assert_eq!(
            bucket_for_ts(TimeInterval::Week, week_b_min_end),
            week_b_min
        );
        assert_eq!(
            bucket_for_ts(TimeInterval::Week, week_b_min_end + 1),
            week_b_min + 1
        );
        assert_eq!(
            bucket_end_ms(TimeInterval::Week, week_b_min.saturating_sub(1)),
            i64::MIN
        );
        // Verify `i64::MIN + 1` never folds onto `1970-01-01` (Week `-1`)!
        assert!(
            bucket_for_ts(TimeInterval::Week, i64::MIN + 1)
                < bucket_for_ts(TimeInterval::Week, min_utc_ms)
        );

        // Sorted extreme timestamp ladder spanning all of `i64::MIN..=i64::MAX`.
        let ladder = [
            i64::MIN,
            i64::MIN + 1,
            min_utc_ms - 1,
            min_utc_ms,
            min_utc_ms + 1,
            -1,
            0,
            1,
            ts_2026_ms,
            max_utc_ms - 1,
            max_utc_ms,
            max_utc_ms + 1,
            i64::MAX - 1,
            i64::MAX,
        ];

        for interval in [TimeInterval::Day, TimeInterval::Week, TimeInterval::Month] {
            let b_min_utc = bucket_for_ts(interval, min_utc_ms);
            let b_max_utc = bucket_for_ts(interval, max_utc_ms);
            assert!(
                bucket_end_ms(interval, b_min_utc) >= min_utc_ms,
                "{interval:?} MIN_UTC end < MIN_UTC"
            );
            assert!(
                bucket_end_ms(interval, b_max_utc) >= max_utc_ms,
                "{interval:?} MAX_UTC end < MAX_UTC"
            );
            assert_eq!(
                bucket_end_ms(interval, bucket_for_ts(interval, i64::MAX)),
                i64::MAX,
                "{interval:?} i64::MAX bucket end must saturate to i64::MAX"
            );
            if interval == TimeInterval::Month {
                assert_eq!(
                    bucket_for_ts(TimeInterval::Month, i64::MAX),
                    b_max_utc,
                    "Month must clamp i64::MAX to MAX_UTC bucket"
                );
                assert_eq!(
                    bucket_for_ts(TimeInterval::Month, i64::MIN),
                    b_min_utc,
                    "Month must clamp i64::MIN to MIN_UTC bucket"
                );
                assert_eq!(
                    bucket_end_ms(TimeInterval::Month, b_max_utc),
                    i64::MAX,
                    "Month MAX_UTC bucket end must saturate to i64::MAX"
                );
                assert!(!enumerate_buckets(TimeInterval::Month, max_utc_ms, i64::MAX).is_empty());
                assert!(!enumerate_buckets(TimeInterval::Month, i64::MIN, min_utc_ms).is_empty());
            }

            // Invariant 1: Strict monotonicity (`t1 <= t2 => bucket(t1) <= bucket(t2)`)
            // Invariant 2: Strict bucket containment (`bucket_end_ms(interval, bucket(ts)) >= ts`
            //              AND for Day/Week exact `bucket_start_ms <= ts` too!)
            // Invariant 3: Non-empty `enumerate_buckets(interval, from_ms, to_ms)` whenever `from_ms <= to_ms`
            let mut prev_b: Option<i64> = None;
            let mut prev_end: Option<i64> = None;
            for &ts in &ladder {
                let b = bucket_for_ts(interval, ts);
                let end_ms = bucket_end_ms(interval, b);
                if let Some(pb) = prev_b {
                    assert!(
                        pb <= b,
                        "{interval:?} violated monotonicity at ts={ts}: prev_b={pb} > b={b}"
                    );
                }
                if let Some(pe) = prev_end {
                    assert!(
                        pe <= end_ms,
                        "{interval:?} bucket_end_ms violated monotonicity at ts={ts}: prev_end={pe} > end_ms={end_ms}"
                    );
                }
                assert!(
                    end_ms >= ts,
                    "{interval:?} violated containment at ts={ts}: b={b}, end_ms={end_ms} < ts"
                );
                if interval == TimeInterval::Week {
                    // Exact `bucket_start_ms <= ts` check (with signed saturation below i64::MIN).
                    let start_ms = b
                        .checked_mul(7)
                        .and_then(|d| d.checked_add(4))
                        .and_then(|d| d.checked_mul(MILLIS_PER_DAY))
                        .unwrap_or(i64::MIN);
                    assert!(
                        start_ms <= ts,
                        "Week violated lower-bound containment at ts={ts}: start_ms={start_ms} > ts"
                    );
                }
                if end_ms < i64::MAX {
                    assert_eq!(
                        bucket_for_ts(interval, end_ms),
                        b,
                        "{interval:?} bucket_end_ms={end_ms} not mapped back to bucket {b}"
                    );
                    if interval != TimeInterval::Month || end_ms >= min_utc_ms {
                        assert_eq!(
                            bucket_for_ts(interval, end_ms + 1),
                            b + 1,
                            "{interval:?} end_ms+1 not mapped to b+1 for b={b}"
                        );
                    }
                }
                assert!(
                    !enumerate_buckets(interval, ts, ts).is_empty(),
                    "{interval:?} enumerate_buckets({ts}, {ts}) was empty"
                );
                prev_b = Some(b);
                prev_end = Some(end_ms);

                // Neighboring label/end calls must remain 100% panic-free.
                let _ = bucket_label(interval, b);
                let _ = bucket_label(interval, b.saturating_sub(1));
                let _ = bucket_end_ms(interval, b.saturating_sub(1));
                let _ = bucket_label(interval, b.saturating_add(1));
                let _ = bucket_end_ms(interval, b.saturating_add(1));
            }

            // Boundary-straddling `enumerate_buckets` pairs must be non-empty & contiguous.
            for (from_ms, to_ms) in [
                (i64::MIN, i64::MIN + 1),
                (i64::MIN, i64::MIN + 7 * MILLIS_PER_DAY),
                (min_utc_ms - 1, min_utc_ms),
                (min_utc_ms - 7 * MILLIS_PER_DAY, min_utc_ms),
                (-1, 0),
                (max_utc_ms - 1, max_utc_ms),
                (max_utc_ms, max_utc_ms + 1),
                (max_utc_ms, max_utc_ms + 7 * MILLIS_PER_DAY),
                (i64::MAX - 7 * MILLIS_PER_DAY, i64::MAX),
                (i64::MAX - 1, i64::MAX),
            ] {
                let buckets = enumerate_buckets(interval, from_ms, to_ms);
                assert!(
                    !buckets.is_empty(),
                    "{interval:?} enumerate_buckets({from_ms}, {to_ms}) returned empty"
                );
                assert_eq!(buckets[0], bucket_for_ts(interval, from_ms));
                assert_eq!(*buckets.last().unwrap(), bucket_for_ts(interval, to_ms));
                for pair in buckets.windows(2) {
                    assert_eq!(pair[1], pair[0] + 1);
                }
            }

            for b in [
                i64::MIN,
                i64::MIN + 1,
                b_min_utc.saturating_sub(2),
                b_min_utc.saturating_sub(1),
                -1,
                0,
                1,
                b_max_utc.saturating_add(1),
                b_max_utc.saturating_add(2),
                i64::MAX - 1,
                i64::MAX,
            ] {
                let _ = bucket_label(interval, b);
                let _ = bucket_end_ms(interval, b);
            }

            assert_eq!(bucket_end_ms(interval, i64::MAX), i64::MAX);
            assert_eq!(bucket_end_ms(interval, i64::MIN), i64::MIN);
        }
    }

    #[test]
    fn daily_person_bitmap_codec_handles_full_i64_range_and_trimming() {
        let ids = [
            i64::MIN,
            i64::MIN + 1,
            -BITMAP_CHUNK_BITS - 1,
            -BITMAP_CHUNK_BITS,
            -1,
            0,
            1,
            BITMAP_CHUNK_BITS - 1,
            BITMAP_CHUNK_BITS,
            10_000_000,
            i64::MAX - 1,
            i64::MAX,
        ];
        let mut prev_chunk = i64::MIN;
        for &id in &ids {
            let (chunk, bit) = bitmap_chunk_and_bit(id);
            assert!(bit < (BITMAP_CHUNK_BITS as usize));
            assert!(chunk >= prev_chunk, "chunk_id must be monotonic with id");
            assert_eq!(
                chunk
                    .checked_mul(BITMAP_CHUNK_BITS)
                    .unwrap()
                    .checked_add(bit as i64)
                    .unwrap(),
                id
            );
            prev_chunk = chunk;
        }

        // Empty chunk encodes to None; single-bit chunk trims to 8 bytes; popcnt exact.
        let mut words = [0u64; BITMAP_CHUNK_WORDS];
        assert!(encode_bitmap_words(&words).is_none());
        words[0] = 1u64 << 5;
        let enc_small = encode_bitmap_words(&words).unwrap();
        assert_eq!(enc_small.len(), 8);
        assert_eq!(bitmap_blob_count_ones(&enc_small), 1);

        words[BITMAP_CHUNK_WORDS - 1] = 1u64 << 63;
        let enc_full = encode_bitmap_words(&words).unwrap();
        assert_eq!(enc_full.len(), BITMAP_CHUNK_WORDS * 8);
        assert_eq!(bitmap_blob_count_ones(&enc_full), 2);

        let mut decoded = [0u64; BITMAP_CHUNK_WORDS];
        or_bitmap_blob_into(&enc_full, &mut decoded);
        assert_eq!(decoded, words);
    }
}
