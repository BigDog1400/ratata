import Foundation

/// Chunk-local 1-based deduplicating string table matching `docs/protocol.md §4.5 (0x0F)`.
/// - `sid = 0` is ALWAYS `""`.
/// - Appended strings receive monotonic IDs `1, 2, ...` and reset per chunk.
/// - UTF-8 byte lengths are capped at `4096` bytes on clean scalar boundaries.
public final class StringTableBuilder {
    private var stringToSid: [String: UInt32] = [:]
    private var entries: [String] = [""]
    private var pendingAppend: [String] = []

    public init() {}

    /// Total interned non-empty strings in the current chunk.
    public var count: Int {
        return entries.count - 1
    }

    /// Whether there are unemitted strings waiting to be flushed in a `StringTableAppend` record.
    public var hasPending: Bool {
        return !pendingAppend.isEmpty
    }

    /// Truncates a string to at most `maxBytes` UTF-8 bytes without splitting any Unicode scalar.
    public static func truncateUtf8(_ string: String, maxBytes: Int = RtrpConstants.maxStringByteLen) -> String {
        if string.utf8.count <= maxBytes {
            return string
        }
        var byteCount = 0
        var endIdx = string.unicodeScalars.startIndex
        for scalar in string.unicodeScalars {
            let scalarLen = scalar.utf8.count
            if byteCount + scalarLen > maxBytes {
                break
            }
            byteCount += scalarLen
            endIdx = string.unicodeScalars.index(after: endIdx)
        }
        return String(string.unicodeScalars[..<endIdx])
    }

    /// Interns a string and returns its chunk-local 1-based `sid` (`0` for empty string).
    @discardableResult
    public func intern(_ raw: String) -> UInt32 {
        if raw.isEmpty {
            return 0
        }
        let bounded = Self.truncateUtf8(raw, maxBytes: RtrpConstants.maxStringByteLen)
        if bounded.isEmpty {
            return 0
        }
        if let existing = stringToSid[bounded] {
            return existing
        }
        let sid = UInt32(entries.count)
        entries.append(bounded)
        stringToSid[bounded] = sid
        pendingAppend.append(bounded)
        return sid
    }

    /// Resolves a chunk-local `sid` back to its string (returns `""` for `0` or out-of-range).
    public func resolve(_ sid: UInt32) -> String {
        let idx = Int(sid)
        guard idx >= 0 && idx < entries.count else {
            return ""
        }
        return entries[idx]
    }

    /// Builds `StringTableAppend (0x0F)` records for all newly interned strings WITHOUT clearing `pendingAppend`,
    /// respecting `MAX_STRINGS_PER_APPEND (4096)` per record.
    public func buildPendingRecords(deltaTsMs: UInt64 = 0) -> [RtrpRecord] {
        guard !pendingAppend.isEmpty else { return [] }
        let cap = RtrpConstants.maxStringsPerAppend
        var records = [RtrpRecord]()
        var offset = 0
        while offset < pendingAppend.count {
            let end = min(pendingAppend.count, offset + cap)
            records.append(RtrpRecord(
                deltaTsMs: deltaTsMs,
                payload: .stringTableAppend(strings: Array(pendingAppend[offset..<end]))
            ))
            offset = end
        }
        return records
    }

    /// Drains all newly interned strings into one or more `StringTableAppend (0x0F)` records,
    /// respecting `MAX_STRINGS_PER_APPEND (4096)` per record.
    public func drainPendingRecords(deltaTsMs: UInt64 = 0) -> [RtrpRecord] {
        let records = buildPendingRecords(deltaTsMs: deltaTsMs)
        pendingAppend.removeAll(keepingCapacity: true)
        return records
    }

    /// Returns a snapshot of all interned non-empty strings (index 0 == sid 1) for inspection/testing.
    public func allInternedStrings() -> [String] {
        return Array(entries.dropFirst())
    }

    /// Resets the string table for a brand-new chunk.
    public func reset() {
        stringToSid.removeAll(keepingCapacity: true)
        entries.removeAll(keepingCapacity: true)
        entries.append("")
        pendingAppend.removeAll(keepingCapacity: true)
    }
}
