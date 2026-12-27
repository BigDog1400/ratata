//! Tagged static-dictionary Zstd codec for event `props_zstd` BLOBs and SQLite UDFs.
//!
//! Wire format for `events.props_zstd`:
//! - `b""` (0 bytes) -> `"{}"`
//! - `[0x00, utf8...]` -> raw UTF-8 JSON (automatically selected when smaller or equal)
//! - `[0x01, zstd_frame...]` -> plain Zstd frame
//! - `[0x02, zstd_dict_v1_frame...]` -> Zstd frame compressed with [`RATATA_PROPS_DICT_V1`]
//!   (`include_dictid = false`, `include_checksum = false`)
//! - Fallback on read: if leading 4 bytes match Zstd magic `0x28 B5 2F FD`, decompress as plain Zstd.

use crate::error::StorageError;
use ratata_core::PropertyMap;
use rusqlite::functions::FunctionFlags;
use rusqlite::types::{Value, ValueRef};
use std::cell::RefCell;
use std::io::Read;
use uuid::Uuid;
use zstd::zstd_safe::DParameter;

/// Maximum permitted decompressed size for any `props_zstd` payload (4 MiB).
pub const MAX_PROPS_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;

/// Maximum Zstd decompression window log (2^22 = 4 MiB) to prevent window-memory OOM bombs.
pub const ZSTD_WINDOW_LOG_MAX: u32 = 22;

/// Default Zstd compression level for event properties.
pub const DEFAULT_PROPS_COMPRESSION_LEVEL: i32 = 3;

/// Wire tag: raw uncompressed UTF-8 JSON.
pub const TAG_RAW: u8 = 0x00;
/// Wire tag: standard Zstd frame without dictionary.
pub const TAG_ZSTD_PLAIN: u8 = 0x01;
/// Wire tag: Zstd frame compressed with [`RATATA_PROPS_DICT_V1`].
pub const TAG_ZSTD_DICT_V1: u8 = 0x02;

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
const FAST_DECOMPRESS_SCRATCH_LEN: usize = 8 * 1024;
const STREAM_CHUNK_LEN: usize = 8 * 1024;

/// Static raw-content Zstd dictionary (v1) tuned for PostHog/Ratata event properties.
///
/// Most frequent keys and JSON idioms are placed near the end of the buffer so Zstd
/// encodes them with the shortest possible repeat/back-reference offsets.
pub const RATATA_PROPS_DICT_V1: &[u8] = concat!(
    // Rare & auxiliary analytics / mobile / campaign keys (earlier offsets)
    r#""$initial_app_build","$initial_app_name","$initial_app_namespace","$initial_app_version","#,
    r#""$initial_browser_version","$initial_os_version","$initial_screen_height","$initial_screen_width","#,
    r#""$initial_viewport_height","$initial_viewport_width","$initial_raw_user_agent","#,
    r#""$initial_utm_content","$initial_utm_term","$initial_gclid","$initial_fbclid","$initial_msclkid","#,
    r#""$app_build","$app_name","$app_namespace","$app_version","$raw_user_agent","#,
    r#""$geoip_country_code","$geoip_city_name","$geoip_time_zone","$ip","$host","#,
    r#""$ignore_sent_at","$active_feature_flags","$anon_distinct_id","$group_type","$group_key","#,
    r#""$group_set","$group_set_once","$set","$set_once","$groups","#,
    r#""gclid","gad_source","gclsrc","dclid","gbraid","wbraid","fbclid","msclkid","twclid","#,
    r#""li_fat_id","mc_cid","igshid","ttclid","rdt_cid","epik","qclid","sccid","oppref","bfcid","irclid","_kx","#,
    // Common domains, locales, versions, user agents, and device dimensions
    r#""Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36","#,
    r#""Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36","#,
    r#""Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1","#,
    r#""Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36","#,
    r#""en-US","en-GB","es-ES","es-MX","pt-BR","fr-FR","de-DE","ja-JP","UTC","#,
    r#""US","GB","CA","DE","FR","ES","BR","MX","IN","AU","JP","NL","SE","#,
    r#""1.0.0","1.1.0","1.2.0","2.0.0","2.1.0","2.4.1","120.0","128.0","130.0","131.0","18.0","17.5","15.0","14.0","13.0","#,
    r#""ratata-web","ratata-rn","ratata-ios","ratata-android","posthog-js","web","react-native","expo","#,
    // Common SaaS / B2B / product analytics attributes and values
    r#""company","organization","workspace","team","account","account_id","org_id","user_id","email","name","role","owner","admin","member","#,
    r#""plan":"free","plan":"starter","plan":"pro","plan":"team","plan":"enterprise","plan":"trial","#,
    r#""currency":"USD","currency":"EUR","currency":"GBP","amount":,"mrr":,"arr":,"seats":,"price":,"quantity":,"total":,"revenue":,"duration_ms":,"latency_ms":,"status":,"success":true,"success":false,"error":"#,
    r#""button_id":"cta_signup","button_id":"cta_upgrade","button_id":"nav_pricing","button_id":"submit","button_id":"btn_","#,
    r#""feature_name":"dashboard","feature_name":"funnels","feature_name":"retention","feature_name":"flags","feature_name":"replay","feature_name":"sql_console","feature_name":"export","#,
    r#""step":,"index":,"count":,"value":,"label":,"category":,"action":,"source":,"medium":,"campaign":,"channel":,"page":,"tab":,"modal":,"form":"#,
    // Common paths, URLs, referrers, and UTM campaign values
    r#""https://app.example.com","https://www.example.com","https://example.com","https://google.com","https://www.google.com","https://github.com","https://twitter.com","https://x.com","https://linkedin.com","https://news.ycombinator.com","https://producthunt.com","#,
    r#""$direct","direct","google.com","www.google.com","github.com","twitter.com","linkedin.com","news.ycombinator.com","t.co","duckduckgo.com","bing.com","#,
    r#""google","github","twitter","linkedin","producthunt","hackernews","newsletter","referral","partner","facebook","instagram","reddit","youtube","#,
    r#""organic","cpc","email","social","referral","paid","display","affiliate","none","(direct)","(none)","#,
    r#""launch","spring_promo","summer_sale","black_friday","retargeting","brand","onboarding","docs","blog","weekly_digest","#,
    r#""/","/pricing","/signup","/login","/logout","/dashboard","/onboarding","/checkout","/settings","/billing","/docs","/blog","/features","/integrations","/home","/profile","/search","/product","/cart","/app","#,
    // Common viewport & screen resolutions
    r#""$screen_width":1920,"$screen_height":1080,"$screen_width":1440,"$screen_height":900,"$screen_width":1280,"$screen_height":720,"$screen_width":390,"$screen_height":844,"$screen_width":375,"$screen_height":812,"$screen_width":412,"$screen_height":915,"#,
    r#""$viewport_width":1920,"$viewport_height":1080,"$viewport_width":1440,"$viewport_height":900,"$viewport_width":1280,"$viewport_height":720,"$viewport_width":390,"$viewport_height":844,"#,
    // Feature flag & experiment properties
    r#""$feature_flag":"checkout-exp","$feature_flag_response":"control","$feature_flag_response":"variant_a","$feature_flag_response":"variant_b","$feature_flag_response":"test","$feature_flag_response":true,"$feature_flag_response":false,"#,
    // Mobile screen names & platforms
    r#""$screen_name":"HomeScreen","$screen_name":"DashboardScreen","$screen_name":"SettingsScreen","$screen_name":"CheckoutScreen","$screen_name":"ProfileScreen","$screen_name":"OnboardingScreen","#,
    // Hottest PostHog/Ratata event property keys & JSON delimiters (closest offsets!)
    r#""$lib":"ratata-web","$lib_version":"0.1.0","utm_term":"","utm_content":"","utm_campaign":"","utm_medium":"","utm_source":"","#,
    r#""$initial_utm_source":"$initial_utm_medium":"$initial_utm_campaign":"$initial_referring_domain":"$initial_referrer":"$initial_pathname":"$initial_current_url":"$initial_browser":"$initial_os":"#,
    r#""$browser":"Chrome","$browser":"Safari","$browser":"Firefox","$browser":"Edge","$browser":"Mobile Safari","$browser_version":"#,
    r#""$device_type":"Desktop","$device_type":"Mobile","$device_type":"Tablet","#,
    r#""$os":"macOS","$os":"Windows","$os":"Linux","$os":"iOS","$os":"Android","#,
    r#""$os_name":"macOS","$os_name":"Windows","$os_name":"Linux","$os_name":"iOS","$os_name":"Android","#,
    r#""$os_version":"$referring_domain":"$referrer":"https://","$pathname":"/","$current_url":"https://","#,
    r#""$window_id":"019","$session_id":"019","#,
    r#"{"$browser":"Chrome","$current_url":"https://","$device_type":"Desktop","$os":"macOS","$os_name":"macOS","$pathname":"/","$referrer":"https://","$referring_domain":"","#,
    r#"","":true,"":false,"":null,"":0,"":1,"":2,"":3,"":4,"":5,"":10,"":100,"":"https://www."#
)
.as_bytes();

/// Reusable, allocation-frugal static-dictionary Zstd codec for event properties.
///
/// Exported at crate root so `benches/` and multi-threaded seeders can instantiate one
/// `PropsCodec` per worker thread and compress identically to live ingestion.
pub struct PropsCodec {
    dict_compressor: zstd::bulk::Compressor<'static>,
    plain_compressor: zstd::bulk::Compressor<'static>,
    dict_decompressor: zstd::bulk::Decompressor<'static>,
    plain_decompressor: zstd::bulk::Decompressor<'static>,
    scratch: Vec<u8>,
}

impl PropsCodec {
    /// Creates a new reusable codec at [`DEFAULT_PROPS_COMPRESSION_LEVEL`].
    pub fn new() -> Result<Self, StorageError> {
        Self::with_level(DEFAULT_PROPS_COMPRESSION_LEVEL)
    }

    /// Creates a new reusable codec at a custom Zstd compression level (e.g. `1` for fast bulk seeding, `3` for live ingest).
    pub fn with_level(level: i32) -> Result<Self, StorageError> {
        let mut dict_compressor =
            zstd::bulk::Compressor::with_dictionary(level, RATATA_PROPS_DICT_V1)
                .map_err(|e| StorageError::Codec(format!("failed to init dict compressor: {e}")))?;
        dict_compressor
            .include_dictid(false)
            .map_err(|e| StorageError::Codec(format!("failed to disable dictid: {e}")))?;
        dict_compressor
            .include_checksum(false)
            .map_err(|e| StorageError::Codec(format!("failed to disable checksum: {e}")))?;

        let mut plain_compressor = zstd::bulk::Compressor::new(level)
            .map_err(|e| StorageError::Codec(format!("failed to init plain compressor: {e}")))?;
        plain_compressor
            .include_checksum(false)
            .map_err(|e| StorageError::Codec(format!("failed to disable plain checksum: {e}")))?;

        let mut dict_decompressor = zstd::bulk::Decompressor::with_dictionary(RATATA_PROPS_DICT_V1)
            .map_err(|e| StorageError::Codec(format!("failed to init dict decompressor: {e}")))?;
        dict_decompressor
            .set_parameter(DParameter::WindowLogMax(ZSTD_WINDOW_LOG_MAX))
            .map_err(|e| StorageError::Codec(format!("failed to set dict window_log_max: {e}")))?;

        let mut plain_decompressor = zstd::bulk::Decompressor::new()
            .map_err(|e| StorageError::Codec(format!("failed to init plain decompressor: {e}")))?;
        plain_decompressor
            .set_parameter(DParameter::WindowLogMax(ZSTD_WINDOW_LOG_MAX))
            .map_err(|e| StorageError::Codec(format!("failed to set plain window_log_max: {e}")))?;

        Ok(Self {
            dict_compressor,
            plain_compressor,
            dict_decompressor,
            plain_decompressor,
            scratch: vec![0u8; FAST_DECOMPRESS_SCRATCH_LEN],
        })
    }

    /// Compresses a [`PropertyMap`] into the tagged `props_zstd` wire representation.
    pub fn compress_map(&mut self, props: &PropertyMap) -> Result<Vec<u8>, StorageError> {
        if props.is_empty() {
            return Ok(Vec::new());
        }
        let raw = serde_json::to_vec(props)?;
        self.compress_json_bytes(&raw)
    }

    /// Compresses raw compact JSON bytes into the tagged `props_zstd` wire representation.
    ///
    /// Automatically selects:
    /// - `b""` when `raw` is empty or `b"{}"`
    /// - `[0x00, raw...]` when `1 + raw.len() <= 1 + compressed.len()`
    /// - `[0x02, dict_v1_zstd...]` otherwise
    pub fn compress_json_bytes(&mut self, raw: &[u8]) -> Result<Vec<u8>, StorageError> {
        if raw.is_empty() || raw == b"{}" {
            return Ok(Vec::new());
        }
        if raw.len() > MAX_PROPS_DECOMPRESSED_BYTES {
            return Err(StorageError::Codec(format!(
                "properties payload {} bytes exceeds {} byte limit",
                raw.len(),
                MAX_PROPS_DECOMPRESSED_BYTES
            )));
        }
        let compressed = self
            .dict_compressor
            .compress(raw)
            .map_err(|e| StorageError::Codec(format!("dict zstd compress failed: {e}")))?;

        if raw.len() <= compressed.len() {
            let mut out = Vec::with_capacity(1 + raw.len());
            out.push(TAG_RAW);
            out.extend_from_slice(raw);
            Ok(out)
        } else {
            let mut out = Vec::with_capacity(1 + compressed.len());
            out.push(TAG_ZSTD_DICT_V1);
            out.extend_from_slice(&compressed);
            Ok(out)
        }
    }

    /// Compresses raw JSON bytes using plain (non-dictionary) Zstd with tag `0x01`.
    pub fn compress_plain_zstd(&mut self, raw: &[u8]) -> Result<Vec<u8>, StorageError> {
        if raw.is_empty() || raw == b"{}" {
            return Ok(Vec::new());
        }
        if raw.len() > MAX_PROPS_DECOMPRESSED_BYTES {
            return Err(StorageError::Codec(format!(
                "properties payload {} bytes exceeds {} byte limit",
                raw.len(),
                MAX_PROPS_DECOMPRESSED_BYTES
            )));
        }
        let compressed = self
            .plain_compressor
            .compress(raw)
            .map_err(|e| StorageError::Codec(format!("plain zstd compress failed: {e}")))?;
        let mut out = Vec::with_capacity(1 + compressed.len());
        out.push(TAG_ZSTD_PLAIN);
        out.extend_from_slice(&compressed);
        Ok(out)
    }

    /// Decompresses a tagged `props_zstd` BLOB and invokes `f` with a borrowed UTF-8 JSON `&str`,
    /// avoiding a heap `String` allocation on the fast path (`""`, `TAG_RAW`, or compressed frames
    /// fitting in `self.scratch`).
    pub(crate) fn decompress_with<F, T>(&mut self, blob: &[u8], f: F) -> Result<T, StorageError>
    where
        F: FnOnce(&str) -> T,
    {
        if blob.is_empty() {
            return Ok(f("{}"));
        }

        // Legacy / raw Zstd frame fallback (leading 4 bytes == Zstd frame magic)
        if blob.len() >= 4 && blob[..4] == ZSTD_MAGIC {
            return self.decompress_frame_with(blob, false, f);
        }

        match blob[0] {
            TAG_RAW => {
                let raw = &blob[1..];
                if raw.len() > MAX_PROPS_DECOMPRESSED_BYTES {
                    return Err(StorageError::Codec(format!(
                        "raw properties payload {} bytes exceeds {} byte limit",
                        raw.len(),
                        MAX_PROPS_DECOMPRESSED_BYTES
                    )));
                }
                let s = std::str::from_utf8(raw)
                    .map_err(|e| StorageError::Codec(format!("invalid utf-8 raw props: {e}")))?;
                Ok(f(s))
            }
            TAG_ZSTD_PLAIN => self.decompress_frame_with(&blob[1..], false, f),
            TAG_ZSTD_DICT_V1 => self.decompress_frame_with(&blob[1..], true, f),
            other => Err(StorageError::Codec(format!(
                "unknown props_zstd wire tag 0x{other:02x}"
            ))),
        }
    }

    /// Decompresses a tagged `props_zstd` BLOB into a UTF-8 JSON string with strict 4 MiB / window bounds.
    pub fn decompress_to_string(&mut self, blob: &[u8]) -> Result<String, StorageError> {
        if blob.is_empty() {
            return Ok("{}".to_owned());
        }

        // Legacy / raw Zstd frame fallback (leading 4 bytes == Zstd frame magic)
        if blob.len() >= 4 && blob[..4] == ZSTD_MAGIC {
            return self.decompress_frame(blob, false);
        }

        match blob[0] {
            TAG_RAW => {
                let raw = &blob[1..];
                if raw.len() > MAX_PROPS_DECOMPRESSED_BYTES {
                    return Err(StorageError::Codec(format!(
                        "raw properties payload {} bytes exceeds {} byte limit",
                        raw.len(),
                        MAX_PROPS_DECOMPRESSED_BYTES
                    )));
                }
                let s = std::str::from_utf8(raw)
                    .map_err(|e| StorageError::Codec(format!("invalid utf-8 raw props: {e}")))?;
                Ok(s.to_owned())
            }
            TAG_ZSTD_PLAIN => self.decompress_frame(&blob[1..], false),
            TAG_ZSTD_DICT_V1 => self.decompress_frame(&blob[1..], true),
            other => Err(StorageError::Codec(format!(
                "unknown props_zstd wire tag 0x{other:02x}"
            ))),
        }
    }

    /// Decompresses a tagged `props_zstd` BLOB directly into a [`PropertyMap`].
    pub fn decompress_to_map(&mut self, blob: &[u8]) -> Result<PropertyMap, StorageError> {
        if blob.is_empty() {
            return Ok(PropertyMap::new());
        }
        self.decompress_with(blob, |json| {
            serde_json::from_str::<PropertyMap>(json)
                .map_err(|e| StorageError::Codec(format!("invalid JSON object in props_zstd: {e}")))
        })?
    }

    fn decompress_frame_with<F, T>(
        &mut self,
        frame: &[u8],
        use_dict: bool,
        f: F,
    ) -> Result<T, StorageError>
    where
        F: FnOnce(&str) -> T,
    {
        if frame.is_empty() {
            return Err(StorageError::Codec("empty zstd frame".to_owned()));
        }

        // Fast path: 99.99% of analytics event properties fit within 8 KiB with zero extra allocations.
        let fast_res = if use_dict {
            self.dict_decompressor
                .decompress_to_buffer(frame, &mut self.scratch)
        } else {
            self.plain_decompressor
                .decompress_to_buffer(frame, &mut self.scratch)
        };

        if let Ok(written) = fast_res {
            let s = std::str::from_utf8(&self.scratch[..written])
                .map_err(|e| StorageError::Codec(format!("invalid utf-8 in props_zstd: {e}")))?;
            return Ok(f(s));
        }

        // Slow path: payload > 8 KiB, corrupt frame, or zip-bomb.
        // Use bounded streaming decoder with explicit window_log_max(22) and hard 4 MiB + 1B overflow probe.
        let owned = decompress_stream_bounded(frame, use_dict)?;
        Ok(f(&owned))
    }

    fn decompress_frame(&mut self, frame: &[u8], use_dict: bool) -> Result<String, StorageError> {
        if frame.is_empty() {
            return Err(StorageError::Codec("empty zstd frame".to_owned()));
        }

        // Fast path: 99.99% of analytics event properties fit within 8 KiB with zero extra allocations.
        let fast_res = if use_dict {
            self.dict_decompressor
                .decompress_to_buffer(frame, &mut self.scratch)
        } else {
            self.plain_decompressor
                .decompress_to_buffer(frame, &mut self.scratch)
        };

        if let Ok(written) = fast_res {
            let s = std::str::from_utf8(&self.scratch[..written])
                .map_err(|e| StorageError::Codec(format!("invalid utf-8 in props_zstd: {e}")))?;
            return Ok(s.to_owned());
        }

        // Slow path: payload > 8 KiB, corrupt frame, or zip-bomb.
        // Use bounded streaming decoder with explicit window_log_max(22) and hard 4 MiB + 1B overflow probe.
        decompress_stream_bounded(frame, use_dict)
    }
}

fn decompress_stream_bounded(frame: &[u8], use_dict: bool) -> Result<String, StorageError> {
    let mut decoder = if use_dict {
        zstd::stream::read::Decoder::with_dictionary(frame, RATATA_PROPS_DICT_V1)
            .map_err(|e| StorageError::Codec(format!("dict stream decoder init failed: {e}")))?
    } else {
        zstd::stream::read::Decoder::with_buffer(frame)
            .map_err(|e| StorageError::Codec(format!("plain stream decoder init failed: {e}")))?
    };

    decoder
        .window_log_max(ZSTD_WINDOW_LOG_MAX)
        .map_err(|e| StorageError::Codec(format!("failed to set stream window_log_max: {e}")))?;

    let mut out = Vec::with_capacity((frame.len().saturating_mul(4)).min(64 * 1024));
    let mut chunk = [0u8; STREAM_CHUNK_LEN];
    loop {
        let n = decoder
            .read(&mut chunk)
            .map_err(|e| StorageError::Codec(format!("zstd decompression failed: {e}")))?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > MAX_PROPS_DECOMPRESSED_BYTES {
            return Err(StorageError::Codec(format!(
                "decompressed properties exceed {} byte limit (zip-bomb rejected)",
                MAX_PROPS_DECOMPRESSED_BYTES
            )));
        }
        out.extend_from_slice(&chunk[..n]);
    }

    String::from_utf8(out)
        .map_err(|e| StorageError::Codec(format!("invalid utf-8 after zstd decompression: {e}")))
}

thread_local! {
    static TL_CODEC: RefCell<Option<PropsCodec>> = const { RefCell::new(None) };
}

fn with_tl_codec<F, T>(f: F) -> Result<T, StorageError>
where
    F: FnOnce(&mut PropsCodec) -> Result<T, StorageError>,
{
    TL_CODEC.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.is_none() {
            *guard = Some(PropsCodec::new()?);
        }
        let codec = guard
            .as_mut()
            .ok_or_else(|| StorageError::Codec("thread-local codec unavailable".to_owned()))?;
        f(codec)
    })
}

/// Decompresses a `props_zstd` BLOB to a JSON string using a thread-local reusable [`PropsCodec`].
pub fn decompress_props_to_string(blob: &[u8]) -> Result<String, StorageError> {
    if blob.is_empty() {
        return Ok("{}".to_owned());
    }
    with_tl_codec(|codec| codec.decompress_to_string(blob))
}

/// Decompresses a `props_zstd` BLOB to a [`PropertyMap`] using a thread-local reusable [`PropsCodec`].
pub fn decompress_props_to_map(blob: &[u8]) -> Result<PropertyMap, StorageError> {
    if blob.is_empty() {
        return Ok(PropertyMap::new());
    }
    with_tl_codec(|codec| codec.decompress_to_map(blob))
}

/// Compresses a [`PropertyMap`] into `props_zstd` bytes using a thread-local reusable [`PropsCodec`].
pub fn compress_props_map(props: &PropertyMap) -> Result<Vec<u8>, StorageError> {
    if props.is_empty() {
        return Ok(Vec::new());
    }
    with_tl_codec(|codec| codec.compress_map(props))
}

/// Registers the `ratata_json(props_zstd)` and `ratata_uuid(uuid)` scalar UDFs on `conn`
/// with `SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_INNOCUOUS` so they work inside views
/// (`events_v`, `events_raw_v`) even when `PRAGMA trusted_schema = 0` and `PRAGMA query_only = 1`.
pub fn register_udfs(conn: &rusqlite::Connection) -> Result<(), StorageError> {
    let flags = FunctionFlags::SQLITE_UTF8
        | FunctionFlags::SQLITE_DETERMINISTIC
        | FunctionFlags::SQLITE_INNOCUOUS;

    conn.create_scalar_function("ratata_json", 1, flags, |ctx| match ctx.get_raw(0) {
        ValueRef::Null => Ok(Value::Null),
        ValueRef::Text(bytes) => {
            let s = std::str::from_utf8(bytes)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
            Ok(Value::Text(s.to_owned()))
        }
        ValueRef::Blob(bytes) => {
            let s = decompress_props_to_string(bytes)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
            Ok(Value::Text(s))
        }
        other => Err(rusqlite::Error::UserFunctionError(Box::new(
            StorageError::Codec(format!(
                "ratata_json expected BLOB/TEXT/NULL, got {other:?}"
            )),
        ))),
    })?;

    conn.create_scalar_function("ratata_uuid", 1, flags, |ctx| match ctx.get_raw(0) {
        ValueRef::Null => Ok(Value::Null),
        ValueRef::Text(bytes) => {
            let s = std::str::from_utf8(bytes)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
            Ok(Value::Text(s.to_owned()))
        }
        ValueRef::Blob(bytes) => {
            let uuid = Uuid::from_slice(bytes)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
            Ok(Value::Text(uuid.hyphenated().to_string()))
        }
        other => Err(rusqlite::Error::UserFunctionError(Box::new(
            StorageError::Codec(format!(
                "ratata_uuid expected BLOB/TEXT/NULL, got {other:?}"
            )),
        ))),
    })?;

    Ok(())
}
