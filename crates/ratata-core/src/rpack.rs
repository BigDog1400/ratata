//! Multi-session `.rpack` Tigris packfile container writer and `Range`-sliceable reader.
//!
//! Layout (`MIN_LEN = 44` bytes):
//! - `[0..16]`: Header (`b"RPAK"`, `version=1`, `flags`, `reserved[2]`, `created_at_ms: u64 LE`)
//! - `[16..index_offset]`: Concatenated raw valid `RTRP` v1 chunks (zero per-entry framing!)
//! - `[index_offset..eof-24]`: Footer Index Table (`entry_count: u32 LE` + `N × 72`-byte entries)
//! - `[eof-24..eof]`: Tail Descriptor (`index_offset: u64 LE`, `index_len: u32 LE`,
//!   `index_crc32: u32 LE`, `b"KAPR"`, `version=1`, `reserved[3]`)

use crate::rtrp::{
    decode_chunk, transcode_compression, validate_header_and_crc, CaptureMode, Compression,
    Platform, RtrpChunk, RtrpError, RTRP_MIN_CHUNK_LEN,
};
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom, Write};

pub const RPACK_MAGIC: [u8; 4] = *b"RPAK";
pub const RPACK_TAIL_MAGIC: [u8; 4] = *b"KAPR";
pub const RPACK_VERSION: u8 = 1;
pub const RPACK_HEADER_LEN: usize = 16;
pub const RPACK_INDEX_ENTRY_LEN: usize = 72;
pub const RPACK_TAIL_LEN: usize = 24;
pub const RPACK_MIN_LEN: usize = RPACK_HEADER_LEN + 4 + RPACK_TAIL_LEN; // 44 bytes
pub const MAX_RPACK_ENTRIES: u32 = 1_048_576;

pub const RPACK_FLAG_HAS_INDEX_CRC32: u8 = 0x01;
pub const RPACK_CHUNK_FLAG_HAS_FULL_SNAPSHOT: u8 = 0x01;
pub const RPACK_CHUNK_FLAG_IS_FINAL: u8 = 0x02;

#[derive(Debug, thiserror::Error)]
pub enum RpackError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("RTRP chunk error: {0}")]
    Rtrp(#[from] RtrpError),
    #[error("invalid .rpack header magic")]
    InvalidHeaderMagic,
    #[error("invalid .rpack tail magic")]
    InvalidTailMagic,
    #[error("unsupported .rpack version {0}")]
    UnsupportedVersion(u8),
    #[error("header version {header} does not match tail version {tail}")]
    VersionMismatch { header: u8, tail: u8 },
    #[error("reserved .rpack header/tail/entry bits are non-zero")]
    ReservedBitsNonZero,
    #[error(".rpack truncated: size {actual} < minimum {expected}")]
    Truncated { expected: u64, actual: u64 },
    #[error("invalid .rpack footer index bounds (offset={index_offset}, len={index_len}, file_len={file_len})")]
    InvalidIndexBounds {
        index_offset: u64,
        index_len: u32,
        file_len: u64,
    },
    #[error(".rpack entry count {0} exceeds max {MAX_RPACK_ENTRIES}")]
    TooManyEntries(u32),
    #[error(".rpack index length mismatch: declared {declared}, expected {expected}")]
    IndexLengthMismatch { declared: u32, expected: u64 },
    #[error(".rpack index CRC-32 mismatch: expected 0x{expected:08x}, computed 0x{actual:08x}")]
    IndexCrcMismatch { expected: u32, actual: u32 },
    #[error(
        ".rpack entry out of data bounds: offset={offset}, len={len}, index_offset={index_offset}"
    )]
    EntryOutOfBounds {
        offset: u64,
        len: u32,
        index_offset: u64,
    },
    #[error(
        ".rpack entry invalid time range: end_ts_ms ({end_ts_ms}) < start_ts_ms ({start_ts_ms})"
    )]
    InvalidTimeRange { start_ts_ms: u64, end_ts_ms: u64 },
    #[error(".rpack chunk CRC-32 mismatch: expected 0x{expected:08x}, computed 0x{actual:08x}")]
    ChunkCrcMismatch { expected: u32, actual: u32 },
    #[error(".rpack entry metadata does not match decoded RTRP chunk header")]
    EntryMetadataMismatch,
}

/// 72-byte fixed-width footer index entry mirroring SQLite `replay_segments`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RpackIndexEntry {
    pub session_id: [u8; 16],
    pub window_id: [u8; 16],
    pub chunk_seq: u32,
    pub byte_offset: u64,
    pub byte_len: u32,
    pub start_ts_ms: u64,
    pub end_ts_ms: u64,
    pub capture_mode: CaptureMode,
    pub compression: Compression,
    pub has_full_snapshot: bool,
    pub is_final: bool,
    pub platform: Platform,
    pub chunk_crc32: u32,
}

impl RpackIndexEntry {
    /// Formats inclusive HTTP `Range` header value (`bytes={start}-{end}`).
    pub fn http_range_header(&self) -> String {
        let end_inclusive = self
            .byte_offset
            .saturating_add(u64::from(self.byte_len).saturating_sub(1));
        format!("bytes={}-{end_inclusive}", self.byte_offset)
    }

    fn write_to(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.session_id);
        out.extend_from_slice(&self.window_id);
        out.extend_from_slice(&self.chunk_seq.to_le_bytes());
        out.extend_from_slice(&self.byte_len.to_le_bytes());
        out.extend_from_slice(&self.byte_offset.to_le_bytes());
        out.extend_from_slice(&self.start_ts_ms.to_le_bytes());
        out.extend_from_slice(&self.end_ts_ms.to_le_bytes());
        out.push(self.capture_mode.to_u8());
        out.push(self.compression.to_u8());
        let mut chunk_flags = 0u8;
        if self.has_full_snapshot {
            chunk_flags |= RPACK_CHUNK_FLAG_HAS_FULL_SNAPSHOT;
        }
        if self.is_final {
            chunk_flags |= RPACK_CHUNK_FLAG_IS_FINAL;
        }
        out.push(chunk_flags);
        out.push(self.platform.to_u8());
        out.extend_from_slice(&self.chunk_crc32.to_le_bytes());
    }

    fn read_from(buf: &[u8; RPACK_INDEX_ENTRY_LEN], index_offset: u64) -> Result<Self, RpackError> {
        let mut session_id = [0u8; 16];
        session_id.copy_from_slice(&buf[0..16]);
        let mut window_id = [0u8; 16];
        window_id.copy_from_slice(&buf[16..32]);
        let chunk_seq = u32::from_le_bytes([buf[32], buf[33], buf[34], buf[35]]);
        let byte_len = u32::from_le_bytes([buf[36], buf[37], buf[38], buf[39]]);
        let byte_offset = u64::from_le_bytes([
            buf[40], buf[41], buf[42], buf[43], buf[44], buf[45], buf[46], buf[47],
        ]);
        let start_ts_ms = u64::from_le_bytes([
            buf[48], buf[49], buf[50], buf[51], buf[52], buf[53], buf[54], buf[55],
        ]);
        let end_ts_ms = u64::from_le_bytes([
            buf[56], buf[57], buf[58], buf[59], buf[60], buf[61], buf[62], buf[63],
        ]);

        if end_ts_ms < start_ts_ms {
            return Err(RpackError::InvalidTimeRange {
                start_ts_ms,
                end_ts_ms,
            });
        }

        if byte_len < RTRP_MIN_CHUNK_LEN as u32 {
            return Err(RpackError::EntryOutOfBounds {
                offset: byte_offset,
                len: byte_len,
                index_offset,
            });
        }
        let end_offset =
            byte_offset
                .checked_add(u64::from(byte_len))
                .ok_or(RpackError::EntryOutOfBounds {
                    offset: byte_offset,
                    len: byte_len,
                    index_offset,
                })?;
        if byte_offset < RPACK_HEADER_LEN as u64 || end_offset > index_offset {
            return Err(RpackError::EntryOutOfBounds {
                offset: byte_offset,
                len: byte_len,
                index_offset,
            });
        }

        let capture_mode = CaptureMode::from_u8(buf[64])?;
        let compression = Compression::from_u8(buf[65])?;
        let chunk_flags = buf[66];
        if (chunk_flags & !(RPACK_CHUNK_FLAG_HAS_FULL_SNAPSHOT | RPACK_CHUNK_FLAG_IS_FINAL)) != 0 {
            return Err(RpackError::ReservedBitsNonZero);
        }
        let platform = Platform::from_u8(buf[67])?;
        let chunk_crc32 = u32::from_le_bytes([buf[68], buf[69], buf[70], buf[71]]);

        Ok(Self {
            session_id,
            window_id,
            chunk_seq,
            byte_offset,
            byte_len,
            start_ts_ms,
            end_ts_ms,
            capture_mode,
            compression,
            has_full_snapshot: (chunk_flags & RPACK_CHUNK_FLAG_HAS_FULL_SNAPSHOT) != 0,
            is_final: (chunk_flags & RPACK_CHUNK_FLAG_IS_FINAL) != 0,
            platform,
            chunk_crc32,
        })
    }
}

/// Coalesced byte span covering consecutive chunks for a `(session_id, window_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionByteRange {
    pub session_id: [u8; 16],
    pub window_id: [u8; 16],
    pub byte_offset: u64,
    pub byte_len: u64,
    pub first_chunk_seq: u32,
    pub last_chunk_seq: u32,
    pub chunk_count: u32,
}

/// Parsed `.rpack` manifest and complete footer index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RpackManifest {
    pub version: u8,
    pub has_index_crc32: bool,
    pub created_at_ms: u64,
    pub total_bytes: u64,
    pub index_offset: u64,
    pub index_len: u32,
    pub entries: Vec<RpackIndexEntry>,
}

impl RpackManifest {
    /// Coalesces adjacent byte-contiguous entries for `session_id` (per `window_id`) into minimal
    /// S3 `Range` GET spans.
    pub fn session_byte_ranges(&self, session_id: [u8; 16]) -> Vec<SessionByteRange> {
        let mut ranges: Vec<SessionByteRange> = Vec::new();
        for entry in self.entries.iter().filter(|e| e.session_id == session_id) {
            if let Some(last) = ranges.last_mut() {
                if last.window_id == entry.window_id
                    && last.byte_offset.checked_add(last.byte_len) == Some(entry.byte_offset)
                {
                    if let Some(new_len) = last.byte_len.checked_add(u64::from(entry.byte_len)) {
                        last.byte_len = new_len;
                        last.last_chunk_seq = entry.chunk_seq;
                        last.chunk_count = last.chunk_count.saturating_add(1);
                        continue;
                    }
                }
            }
            ranges.push(SessionByteRange {
                session_id: entry.session_id,
                window_id: entry.window_id,
                byte_offset: entry.byte_offset,
                byte_len: u64::from(entry.byte_len),
                first_chunk_seq: entry.chunk_seq,
                last_chunk_seq: entry.chunk_seq,
                chunk_count: 1,
            });
        }
        ranges
    }
}

/// O(1) RAM streaming `.rpack` writer.
pub struct RpackWriter<W: Write> {
    writer: W,
    created_at_ms: u64,
    has_index_crc32: bool,
    current_offset: u64,
    entries: Vec<RpackIndexEntry>,
}

impl<W: Write> RpackWriter<W> {
    /// Writes the 16-byte `.rpack` header and initializes streaming state.
    pub fn new(mut writer: W, created_at_ms: u64) -> Result<Self, RpackError> {
        let mut header = [0u8; RPACK_HEADER_LEN];
        header[0..4].copy_from_slice(&RPACK_MAGIC);
        header[4] = RPACK_VERSION;
        header[5] = RPACK_FLAG_HAS_INDEX_CRC32;
        header[6..8].copy_from_slice(&[0u8, 0u8]);
        header[8..16].copy_from_slice(&created_at_ms.to_le_bytes());
        writer.write_all(&header)?;

        Ok(Self {
            writer,
            created_at_ms,
            has_index_crc32: true,
            current_offset: RPACK_HEADER_LEN as u64,
            entries: Vec::new(),
        })
    }

    /// Validates `rtrp_bytes` header & CRC-32 in O(1), streams bytes directly to the underlying
    /// writer, and returns its recorded [`RpackIndexEntry`].
    pub fn append_raw_rtrp_chunk(
        &mut self,
        rtrp_bytes: &[u8],
    ) -> Result<RpackIndexEntry, RpackError> {
        if self.entries.len() >= MAX_RPACK_ENTRIES as usize {
            return Err(RpackError::TooManyEntries((self.entries.len() + 1) as u32));
        }
        let wh = validate_header_and_crc(rtrp_bytes)?;
        let byte_len = u32::try_from(rtrp_bytes.len())
            .map_err(|_| RpackError::Rtrp(RtrpError::IntegerOutOfRange))?;
        let byte_offset = self.current_offset;
        let chunk_crc32 = crc32fast::hash(rtrp_bytes);

        self.writer.write_all(rtrp_bytes)?;
        self.current_offset = self
            .current_offset
            .checked_add(u64::from(byte_len))
            .ok_or(RpackError::Rtrp(RtrpError::IntegerOutOfRange))?;

        let entry = RpackIndexEntry {
            session_id: wh.meta.session_id,
            window_id: wh.meta.window_id,
            chunk_seq: wh.meta.chunk_seq,
            byte_offset,
            byte_len,
            start_ts_ms: wh.meta.base_ts_ms,
            end_ts_ms: wh.meta.end_ts_ms,
            capture_mode: wh.meta.capture_mode,
            compression: wh.meta.compression,
            has_full_snapshot: wh.meta.has_full_snapshot,
            is_final: wh.meta.is_final,
            platform: wh.meta.platform,
            chunk_crc32,
        };
        self.entries.push(entry.clone());
        Ok(entry)
    }

    /// Encodes a logical [`RtrpChunk`] (optionally overriding compression codec) and appends it.
    pub fn append_chunk(
        &mut self,
        chunk: &RtrpChunk,
        override_compression: Option<Compression>,
    ) -> Result<RpackIndexEntry, RpackError> {
        let wire = if let Some(target) = override_compression {
            let mut cloned = chunk.clone();
            cloned.header.compression = target;
            crate::rtrp::encode_chunk(&cloned)?
        } else {
            crate::rtrp::encode_chunk(chunk)?
        };
        self.append_raw_rtrp_chunk(&wire)
    }

    /// Finalizes the `.rpack` by writing the Footer Index Table and 24-byte Tail Descriptor.
    pub fn finish(mut self) -> Result<(W, RpackManifest), RpackError> {
        let index_offset = self.current_offset;
        let entry_count = self.entries.len() as u32;
        let index_len_usize = 4 + self.entries.len() * RPACK_INDEX_ENTRY_LEN;
        let index_len =
            u32::try_from(index_len_usize).map_err(|_| RpackError::TooManyEntries(entry_count))?;

        let mut index_bytes = Vec::with_capacity(index_len_usize);
        index_bytes.extend_from_slice(&entry_count.to_le_bytes());
        for entry in &self.entries {
            entry.write_to(&mut index_bytes);
        }

        let index_crc32 = if self.has_index_crc32 {
            crc32fast::hash(&index_bytes)
        } else {
            0
        };

        self.writer.write_all(&index_bytes)?;

        let mut tail = [0u8; RPACK_TAIL_LEN];
        tail[0..8].copy_from_slice(&index_offset.to_le_bytes());
        tail[8..12].copy_from_slice(&index_len.to_le_bytes());
        tail[12..16].copy_from_slice(&index_crc32.to_le_bytes());
        tail[16..20].copy_from_slice(&RPACK_TAIL_MAGIC);
        tail[20] = RPACK_VERSION;
        tail[21..24].copy_from_slice(&[0u8, 0u8, 0u8]);
        self.writer.write_all(&tail)?;
        self.writer.flush()?;

        let total_bytes = index_offset + u64::from(index_len) + RPACK_TAIL_LEN as u64;
        let manifest = RpackManifest {
            version: RPACK_VERSION,
            has_index_crc32: self.has_index_crc32,
            created_at_ms: self.created_at_ms,
            total_bytes,
            index_offset,
            index_len,
            entries: self.entries,
        };
        Ok((self.writer, manifest))
    }
}

type ChunkSortKey = ([u8; 16], [u8; 16], u32, usize);

/// Sorts raw validated `RTRP` v1 chunks by `(session_id, window_id, chunk_seq)` and packs them
/// contiguously into an `.rpack` buffer (optionally transcoding compression, e.g. to `Zstd`).
pub fn pack_chunks_grouped(
    raw_chunks: &[Vec<u8>],
    created_at_ms: u64,
    target_compression: Option<Compression>,
) -> Result<(Vec<u8>, RpackManifest), RpackError> {
    let mut keyed: Vec<(ChunkSortKey, Vec<u8>)> = Vec::with_capacity(raw_chunks.len());

    for (idx, raw) in raw_chunks.iter().enumerate() {
        let wh = validate_header_and_crc(raw)?;
        let bytes = match target_compression {
            Some(codec) if codec != wh.meta.compression => transcode_compression(raw, codec)?,
            _ => raw.clone(),
        };
        keyed.push((
            (
                wh.meta.session_id,
                wh.meta.window_id,
                wh.meta.chunk_seq,
                idx,
            ),
            bytes,
        ));
    }

    keyed.sort_by_key(|a| a.0);

    let mut writer = RpackWriter::new(Vec::new(), created_at_ms)?;
    for (_, bytes) in &keyed {
        writer.append_raw_rtrp_chunk(bytes)?;
    }
    writer.finish()
}

struct RpackHeaderTail {
    version: u8,
    has_index_crc32: bool,
    created_at_ms: u64,
    index_offset: u64,
    index_len: u32,
    index_crc32: u32,
}

fn parse_header_and_tail(
    header: &[u8; RPACK_HEADER_LEN],
    tail: &[u8; RPACK_TAIL_LEN],
    file_len: u64,
) -> Result<RpackHeaderTail, RpackError> {
    if header[0..4] != RPACK_MAGIC {
        return Err(RpackError::InvalidHeaderMagic);
    }
    let version = header[4];
    if version != RPACK_VERSION {
        return Err(RpackError::UnsupportedVersion(version));
    }
    let flags = header[5];
    if (flags & !RPACK_FLAG_HAS_INDEX_CRC32) != 0 {
        return Err(RpackError::ReservedBitsNonZero);
    }
    if header[6..8] != [0, 0] {
        return Err(RpackError::ReservedBitsNonZero);
    }
    let has_index_crc32 = (flags & RPACK_FLAG_HAS_INDEX_CRC32) != 0;
    let created_at_ms = u64::from_le_bytes([
        header[8], header[9], header[10], header[11], header[12], header[13], header[14],
        header[15],
    ]);

    if tail[16..20] != RPACK_TAIL_MAGIC {
        return Err(RpackError::InvalidTailMagic);
    }
    let tail_version = tail[20];
    if tail_version != version {
        return Err(RpackError::VersionMismatch {
            header: version,
            tail: tail_version,
        });
    }
    if tail[21..24] != [0, 0, 0] {
        return Err(RpackError::ReservedBitsNonZero);
    }

    let index_offset = u64::from_le_bytes([
        tail[0], tail[1], tail[2], tail[3], tail[4], tail[5], tail[6], tail[7],
    ]);
    let index_len = u32::from_le_bytes([tail[8], tail[9], tail[10], tail[11]]);
    let index_crc32 = u32::from_le_bytes([tail[12], tail[13], tail[14], tail[15]]);
    if !has_index_crc32 && index_crc32 != 0 {
        return Err(RpackError::IndexCrcMismatch {
            expected: 0,
            actual: index_crc32,
        });
    }

    let expected_tail_start =
        file_len
            .checked_sub(RPACK_TAIL_LEN as u64)
            .ok_or(RpackError::Truncated {
                expected: RPACK_MIN_LEN as u64,
                actual: file_len,
            })?;
    let index_end =
        index_offset
            .checked_add(u64::from(index_len))
            .ok_or(RpackError::InvalidIndexBounds {
                index_offset,
                index_len,
                file_len,
            })?;

    if index_offset < RPACK_HEADER_LEN as u64 || index_len < 4 || index_end != expected_tail_start {
        return Err(RpackError::InvalidIndexBounds {
            index_offset,
            index_len,
            file_len,
        });
    }

    Ok(RpackHeaderTail {
        version,
        has_index_crc32,
        created_at_ms,
        index_offset,
        index_len,
        index_crc32,
    })
}

fn parse_index_bytes(
    index_bytes: &[u8],
    meta: &RpackHeaderTail,
    total_bytes: u64,
) -> Result<RpackManifest, RpackError> {
    if meta.has_index_crc32 {
        let actual_crc = crc32fast::hash(index_bytes);
        if actual_crc != meta.index_crc32 {
            return Err(RpackError::IndexCrcMismatch {
                expected: meta.index_crc32,
                actual: actual_crc,
            });
        }
    }

    let entry_count = u32::from_le_bytes([
        index_bytes[0],
        index_bytes[1],
        index_bytes[2],
        index_bytes[3],
    ]);
    if entry_count > MAX_RPACK_ENTRIES {
        return Err(RpackError::TooManyEntries(entry_count));
    }

    let expected_len = 4u64 + u64::from(entry_count) * (RPACK_INDEX_ENTRY_LEN as u64);
    if u64::from(meta.index_len) != expected_len {
        return Err(RpackError::IndexLengthMismatch {
            declared: meta.index_len,
            expected: expected_len,
        });
    }

    let mut entries = Vec::with_capacity((entry_count as usize).min(256));
    let mut pos = 4;
    for _ in 0..entry_count {
        let mut raw_entry = [0u8; RPACK_INDEX_ENTRY_LEN];
        raw_entry.copy_from_slice(&index_bytes[pos..pos + RPACK_INDEX_ENTRY_LEN]);
        entries.push(RpackIndexEntry::read_from(&raw_entry, meta.index_offset)?);
        pos += RPACK_INDEX_ENTRY_LEN;
    }

    Ok(RpackManifest {
        version: meta.version,
        has_index_crc32: meta.has_index_crc32,
        created_at_ms: meta.created_at_ms,
        total_bytes,
        index_offset: meta.index_offset,
        index_len: meta.index_len,
        entries,
    })
}

/// Reads and verifies an `.rpack` manifest from an in-memory byte slice.
pub fn read_index(pack_bytes: &[u8]) -> Result<RpackManifest, RpackError> {
    if pack_bytes.len() < RPACK_MIN_LEN {
        return Err(RpackError::Truncated {
            expected: RPACK_MIN_LEN as u64,
            actual: pack_bytes.len() as u64,
        });
    }
    let mut header = [0u8; RPACK_HEADER_LEN];
    header.copy_from_slice(&pack_bytes[0..RPACK_HEADER_LEN]);
    let mut tail = [0u8; RPACK_TAIL_LEN];
    tail.copy_from_slice(&pack_bytes[pack_bytes.len() - RPACK_TAIL_LEN..]);

    let file_len = pack_bytes.len() as u64;
    let meta = parse_header_and_tail(&header, &tail, file_len)?;

    let idx_start = meta.index_offset as usize;
    let idx_end = idx_start + meta.index_len as usize;
    parse_index_bytes(&pack_bytes[idx_start..idx_end], &meta, file_len)
}

/// O(index_size) offline reader using `Seek` (reads 16 B header + 24 B tail + footer index
/// without loading the Data Region into RAM).
pub fn read_index_from_reader<R: Read + Seek>(reader: &mut R) -> Result<RpackManifest, RpackError> {
    let file_len = reader.seek(SeekFrom::End(0))?;
    if file_len < RPACK_MIN_LEN as u64 {
        return Err(RpackError::Truncated {
            expected: RPACK_MIN_LEN as u64,
            actual: file_len,
        });
    }

    reader.seek(SeekFrom::Start(0))?;
    let mut header = [0u8; RPACK_HEADER_LEN];
    reader.read_exact(&mut header)?;

    reader.seek(SeekFrom::Start(file_len - RPACK_TAIL_LEN as u64))?;
    let mut tail = [0u8; RPACK_TAIL_LEN];
    reader.read_exact(&mut tail)?;

    let meta = parse_header_and_tail(&header, &tail, file_len)?;

    // Cap allocation sanity against MAX_RPACK_ENTRIES before reading index into memory.
    let max_index_bytes = 4u64 + u64::from(MAX_RPACK_ENTRIES) * (RPACK_INDEX_ENTRY_LEN as u64);
    if u64::from(meta.index_len) > max_index_bytes {
        return Err(RpackError::TooManyEntries(MAX_RPACK_ENTRIES + 1));
    }

    reader.seek(SeekFrom::Start(meta.index_offset))?;
    let mut index_bytes = vec![0u8; meta.index_len as usize];
    reader.read_exact(&mut index_bytes)?;

    parse_index_bytes(&index_bytes, &meta, file_len)
}

/// Extracts the exact raw `RTRP` v1 byte slice for `entry` (matching S3 `Range` GET) and
/// verifies `entry.chunk_crc32`.
pub fn extract_entry_slice<'a>(
    pack_bytes: &'a [u8],
    entry: &RpackIndexEntry,
) -> Result<&'a [u8], RpackError> {
    let start = usize::try_from(entry.byte_offset).map_err(|_| RpackError::EntryOutOfBounds {
        offset: entry.byte_offset,
        len: entry.byte_len,
        index_offset: pack_bytes.len() as u64,
    })?;
    let end = start
        .checked_add(entry.byte_len as usize)
        .ok_or(RpackError::EntryOutOfBounds {
            offset: entry.byte_offset,
            len: entry.byte_len,
            index_offset: pack_bytes.len() as u64,
        })?;
    if entry.byte_len < RTRP_MIN_CHUNK_LEN as u32
        || start < RPACK_HEADER_LEN
        || end > pack_bytes.len()
    {
        return Err(RpackError::EntryOutOfBounds {
            offset: entry.byte_offset,
            len: entry.byte_len,
            index_offset: pack_bytes.len() as u64,
        });
    }

    let slice = &pack_bytes[start..end];
    let actual_crc = crc32fast::hash(slice);
    if actual_crc != entry.chunk_crc32 {
        return Err(RpackError::ChunkCrcMismatch {
            expected: entry.chunk_crc32,
            actual: actual_crc,
        });
    }
    Ok(slice)
}

/// Extracts and fully decodes an [`RtrpChunk`] for `entry`, verifying `chunk_crc32` and
/// confirming parity between the index entry metadata and the decoded chunk header.
pub fn extract_entry_chunk(
    pack_bytes: &[u8],
    entry: &RpackIndexEntry,
) -> Result<RtrpChunk, RpackError> {
    let slice = extract_entry_slice(pack_bytes, entry)?;
    let chunk = decode_chunk(slice)?;
    if chunk.header.session_id != entry.session_id
        || chunk.header.window_id != entry.window_id
        || chunk.header.chunk_seq != entry.chunk_seq
        || chunk.header.base_ts_ms != entry.start_ts_ms
        || chunk.header.end_ts_ms != entry.end_ts_ms
        || chunk.header.capture_mode != entry.capture_mode
        || chunk.header.compression != entry.compression
        || chunk.header.has_full_snapshot != entry.has_full_snapshot
        || chunk.header.is_final != entry.is_final
        || chunk.header.platform != entry.platform
    {
        return Err(RpackError::EntryMetadataMismatch);
    }
    Ok(chunk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rtrp::{
        decode_stream, encode_chunk, LifecycleState, Orientation, RecordPayload, RtrpChunkHeader,
        RtrpPayload, RtrpRecord,
    };
    use std::io::Cursor;

    fn make_chunk(session_byte: u8, seq: u32, codec: Compression) -> RtrpChunk {
        RtrpChunk {
            header: RtrpChunkHeader {
                compression: codec,
                capture_mode: CaptureMode::MobileWireframe,
                has_crc32: true,
                is_final: seq == 1,
                has_full_snapshot: seq == 0,
                session_id: [session_byte; 16],
                window_id: [0u8; 16],
                chunk_seq: seq,
                base_ts_ms: 1_766_289_600_000 + u64::from(seq) * 5_000,
                end_ts_ms: 1_766_289_604_000 + u64::from(seq) * 5_000,
                platform: Platform::Android,
                viewport_w: 360,
                viewport_h: 800,
                density_x100: 200,
                orientation: Orientation::Portrait,
                sdk_ver: "0.1.0".into(),
                extensions: Vec::new(),
            },
            payload: RtrpPayload::Mobile(vec![RtrpRecord {
                delta_ts_ms: 100,
                payload: RecordPayload::LifecycleEvent {
                    state: LifecycleState::Foreground,
                    dropped_count: seq,
                },
            }]),
        }
    }

    #[test]
    fn empty_rpack_is_exact_44_bytes() {
        let writer = RpackWriter::new(Vec::new(), 1_766_289_600_000).unwrap();
        let (bytes, manifest) = writer.finish().unwrap();
        assert_eq!(bytes.len(), RPACK_MIN_LEN);
        assert_eq!(manifest.entries.len(), 0);
        assert_eq!(read_index(&bytes).unwrap(), manifest);
    }

    #[test]
    fn grouped_pack_supports_single_range_stream_decode_and_seek_reader() {
        let c_b1 = encode_chunk(&make_chunk(2, 1, Compression::DeflateRaw)).unwrap();
        let c_a1 = encode_chunk(&make_chunk(1, 1, Compression::None)).unwrap();
        let c_a0 = encode_chunk(&make_chunk(1, 0, Compression::DeflateRaw)).unwrap();
        let c_b0 = encode_chunk(&make_chunk(2, 0, Compression::Gzip)).unwrap();

        let (pack, manifest) = pack_chunks_grouped(
            &[c_b1, c_a1, c_a0, c_b0],
            1_766_289_700_000,
            Some(Compression::Zstd),
        )
        .unwrap();

        assert_eq!(read_index(&pack).unwrap(), manifest);
        let mut cursor = Cursor::new(&pack);
        assert_eq!(read_index_from_reader(&mut cursor).unwrap(), manifest);

        // Session 1 chunks must be contiguous -> 1 Range GET decodes both chunks in order!
        let ranges = manifest.session_byte_ranges([1u8; 16]);
        assert_eq!(ranges.len(), 1);
        assert_eq!(ranges[0].chunk_count, 2);
        let start = ranges[0].byte_offset as usize;
        let end = start + ranges[0].byte_len as usize;
        let stream = decode_stream(&pack[start..end]).unwrap();
        assert_eq!(stream.len(), 2);
        assert_eq!(stream[0].header.chunk_seq, 0);
        assert_eq!(stream[1].header.chunk_seq, 1);
        assert_eq!(stream[0].header.compression, Compression::Zstd);

        for entry in &manifest.entries {
            let chunk = extract_entry_chunk(&pack, entry).unwrap();
            assert_eq!(chunk.header.chunk_seq, entry.chunk_seq);
            assert!(entry.http_range_header().starts_with("bytes="));
        }
    }

    #[test]
    fn defensive_hardening_rejects_short_entry_nonzero_disabled_crc_and_overflow_ranges() {
        // 1. session_byte_ranges MUST NEVER panic on forged/deserialized u64 overflow offsets
        let sid = [7u8; 16];
        let forged = RpackManifest {
            version: RPACK_VERSION,
            has_index_crc32: true,
            created_at_ms: 0,
            total_bytes: 0,
            index_offset: 16,
            index_len: 4,
            entries: vec![
                RpackIndexEntry {
                    session_id: sid,
                    window_id: [0u8; 16],
                    chunk_seq: 0,
                    byte_offset: u64::MAX - 5,
                    byte_len: 100,
                    start_ts_ms: 0,
                    end_ts_ms: 0,
                    capture_mode: CaptureMode::MobileWireframe,
                    compression: Compression::None,
                    has_full_snapshot: false,
                    is_final: false,
                    platform: Platform::Android,
                    chunk_crc32: 0,
                },
                RpackIndexEntry {
                    session_id: sid,
                    window_id: [0u8; 16],
                    chunk_seq: 1,
                    byte_offset: 16,
                    byte_len: 100,
                    start_ts_ms: 0,
                    end_ts_ms: 0,
                    capture_mode: CaptureMode::MobileWireframe,
                    compression: Compression::None,
                    has_full_snapshot: false,
                    is_final: false,
                    platform: Platform::Android,
                    chunk_crc32: 0,
                },
            ],
        };
        let ranges = forged.session_byte_ranges(sid);
        assert_eq!(ranges.len(), 2);

        // 2. byte_len == 0 or < 77 (RTRP_MIN_CHUNK_LEN) rejected in RpackIndexEntry::read_from
        let c0 = encode_chunk(&make_chunk(1, 0, Compression::None)).unwrap();
        let (mut pack, manifest) = pack_chunks_grouped(&[c0], 1_766_289_700_000, None).unwrap();
        let idx_off = manifest.index_offset as usize;
        // Patch entry[0].byte_len (at idx_off + 4 + 36) to 0 and recompute index_crc32
        let mut zero_len_pack = pack.clone();
        zero_len_pack[idx_off + 4 + 36..idx_off + 4 + 40].copy_from_slice(&0u32.to_le_bytes());
        let idx_end = idx_off + manifest.index_len as usize;
        let new_crc = crc32fast::hash(&zero_len_pack[idx_off..idx_end]);
        zero_len_pack[idx_end + 12..idx_end + 16].copy_from_slice(&new_crc.to_le_bytes());
        assert!(matches!(
            read_index(&zero_len_pack),
            Err(RpackError::EntryOutOfBounds { len: 0, .. })
        ));

        // Patch entry[0].byte_len to 76 (< 77 minimum valid RTRP chunk len)
        let mut short_len_pack = pack.clone();
        short_len_pack[idx_off + 4 + 36..idx_off + 4 + 40].copy_from_slice(&76u32.to_le_bytes());
        let short_crc = crc32fast::hash(&short_len_pack[idx_off..idx_end]);
        short_len_pack[idx_end + 12..idx_end + 16].copy_from_slice(&short_crc.to_le_bytes());
        assert!(matches!(
            read_index(&short_len_pack),
            Err(RpackError::EntryOutOfBounds { len: 76, .. })
        ));

        // 3. has_index_crc32 == false (header.flags = 0) with non-zero index_crc32 MUST be rejected
        pack[5] = 0; // clear RPACK_FLAG_HAS_INDEX_CRC32
        pack[idx_end + 12..idx_end + 16].copy_from_slice(&0xDEAD_BEEFu32.to_le_bytes());
        assert!(matches!(
            read_index(&pack),
            Err(RpackError::IndexCrcMismatch {
                expected: 0,
                actual: 0xDEAD_BEEF
            })
        ));
        // Clearing index_crc32 to 0 succeeds when has_index_crc32 == false
        pack[idx_end + 12..idx_end + 16].copy_from_slice(&0u32.to_le_bytes());
        let parsed = read_index(&pack).unwrap();
        assert!(!parsed.has_index_crc32);
    }
}
