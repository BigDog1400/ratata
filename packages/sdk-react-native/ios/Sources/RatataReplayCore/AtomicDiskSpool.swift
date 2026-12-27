import Foundation

public enum AtomicSpoolError: Error, Equatable, Sendable {
    case chunkExceedsMaxBytes(chunkBytes: Int, maxBytes: Int)
    case invalidChunkId(String)
    case ioFailure(String)
}

public struct SpooledFileEntry: Equatable, Sendable {
    public let chunkId: String
    public let byteLength: Int
    public let bytes: [UInt8]

    public init(chunkId: String, byteLength: Int, bytes: [UInt8]) {
        self.chunkId = chunkId
        self.byteLength = byteLength
        self.bytes = bytes
    }
}

/// Bounded 4 MiB atomic disk spool for offline-first RTRP v1 chunks.
/// - Atomic `.tmp -> .rtrp` commit via `FileManager.moveItem`.
/// - Startup sweep cleans up any orphaned `*.tmp` files.
/// - FIFO oldest eviction when `totalBytes + incoming > maxBytes`.
/// - Oversized single chunks (`> maxBytes`) are rejected WITHOUT wiping existing spool contents.
/// - Non-destructive `peekOldest(maxChunks:)` + atomic `ack(chunkId:)`.
public final class AtomicDiskSpool {
    public static let defaultMaxBytes: Int = 4 * 1024 * 1024 // 4 MiB

    public let directoryURL: URL
    public let maxBytes: Int

    private let lock = NSLock()
    private let fileManager: FileManager
    private var tieBreaker: UInt32 = 0

    public init(
        directoryURL: URL,
        maxBytes: Int = AtomicDiskSpool.defaultMaxBytes,
        fileManager: FileManager = .default
    ) throws {
        self.directoryURL = directoryURL
        self.maxBytes = max(1, maxBytes)
        self.fileManager = fileManager

        try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)

        #if os(iOS) || os(macOS)
        var dirURL = directoryURL
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        try? dirURL.setResourceValues(resourceValues)
        #endif

        cleanupOrphanTempFilesLocked()
        initializeTieBreakerLocked()
    }

    private func initializeTieBreakerLocked() {
        let existing = listSortedRtrpFilesLocked()
        var maxTie: UInt32 = 0
        var foundAny = false
        for item in existing {
            let base = item.url.deletingPathExtension().lastPathComponent
            let parts = base.split(separator: "_", omittingEmptySubsequences: false)
            if parts.count >= 2, let parsed = UInt32(parts[1]) {
                if !foundAny || parsed > maxTie {
                    maxTie = parsed
                    foundAny = true
                }
            }
        }
        if foundAny {
            self.tieBreaker = maxTie &+ 1
        }
    }

    /// Removes any leftover `*.tmp` files from interrupted writes on startup.
    @discardableResult
    public func cleanupOrphanTempFiles() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return cleanupOrphanTempFilesLocked()
    }

    @discardableResult
    private func cleanupOrphanTempFilesLocked() -> Int {
        guard let urls = try? fileManager.contentsOfDirectory(
            at: directoryURL,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) else {
            return 0
        }
        var removed = 0
        for url in urls where url.pathExtension == "tmp" {
            if (try? fileManager.removeItem(at: url)) != nil {
                removed += 1
            }
        }
        return removed
    }

    private func listSortedRtrpFilesLocked() -> [(url: URL, size: Int)] {
        guard let urls = try? fileManager.contentsOfDirectory(
            at: directoryURL,
            includingPropertiesForKeys: [.fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else {
            return []
        }
        var files = [(url: URL, size: Int)]()
        for url in urls where url.pathExtension == "rtrp" {
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ??
                ((try? fileManager.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0)
            files.append((url: url, size: max(0, size)))
        }
        files.sort { $0.url.lastPathComponent < $1.url.lastPathComponent }
        return files
    }

    /// Returns current `(chunkCount, totalBytes)` in the spool.
    public func stats() -> (chunks: Int, bytes: Int) {
        lock.lock()
        defer { lock.unlock() }
        let files = listSortedRtrpFilesLocked()
        let total = files.reduce(0) { $0 + $1.size }
        return (files.count, total)
    }

    /// Atomically commits a single RTRP v1 chunk to disk, evicting oldest `.rtrp` files FIFO if needed.
    /// Rejects chunks larger than `maxBytes` without wiping existing spool files.
    @discardableResult
    public func append(
        bytes: [UInt8],
        timestampMs: UInt64,
        chunkSeq: UInt32
    ) throws -> String {
        if bytes.count > maxBytes {
            throw AtomicSpoolError.chunkExceedsMaxBytes(chunkBytes: bytes.count, maxBytes: maxBytes)
        }

        lock.lock()
        defer { lock.unlock() }

        let existing = listSortedRtrpFilesLocked()
        var currentBytes = existing.reduce(0) { $0 + $1.size }

        // FIFO oldest eviction to enforce hard cap
        var evictIndex = 0
        while currentBytes + bytes.count > maxBytes && evictIndex < existing.count {
            let victim = existing[evictIndex]
            try? fileManager.removeItem(at: victim.url)
            currentBytes = max(0, currentBytes - victim.size)
            evictIndex += 1
        }

        var chunkId = ""
        var tmpURL = directoryURL
        var finalURL = directoryURL
        while true {
            let seqId = tieBreaker
            tieBreaker &+= 1
            chunkId = String(format: "%013llu_%08u_%08u", timestampMs, seqId, chunkSeq)
            tmpURL = directoryURL.appendingPathComponent("\(chunkId).tmp")
            finalURL = directoryURL.appendingPathComponent("\(chunkId).rtrp")
            if !fileManager.fileExists(atPath: finalURL.path) && !fileManager.fileExists(atPath: tmpURL.path) {
                break
            }
        }

        do {
            try Data(bytes).write(to: tmpURL, options: [.atomic])
            try fileManager.moveItem(at: tmpURL, to: finalURL)
        } catch {
            try? fileManager.removeItem(at: tmpURL)
            throw AtomicSpoolError.ioFailure(error.localizedDescription)
        }

        return chunkId
    }

    /// Non-destructively peeks up to `maxChunks` oldest unacked chunks in FIFO chronological order.
    public func peekOldest(maxChunks: Int) -> [SpooledFileEntry] {
        guard maxChunks > 0 else { return [] }
        lock.lock()
        defer { lock.unlock() }

        let files = listSortedRtrpFilesLocked()
        var entries = [SpooledFileEntry]()
        entries.reserveCapacity(min(maxChunks, files.count))

        for item in files.prefix(maxChunks) {
            guard let data = try? Data(contentsOf: item.url) else { continue }
            let chunkId = item.url.deletingPathExtension().lastPathComponent
            let bytes = [UInt8](data)
            entries.append(SpooledFileEntry(chunkId: chunkId, byteLength: bytes.count, bytes: bytes))
        }
        return entries
    }

    /// Atomically removes an acknowledged chunk from the spool.
    @discardableResult
    public func ack(chunkId: String) -> Bool {
        guard !chunkId.isEmpty,
              chunkId != ".",
              !chunkId.contains("/"),
              !chunkId.contains("\\"),
              !chunkId.contains(".."),
              !chunkId.contains("\0")
        else {
            return false
        }
        lock.lock()
        defer { lock.unlock() }

        let finalURL = directoryURL.appendingPathComponent("\(chunkId).rtrp")
        guard fileManager.fileExists(atPath: finalURL.path) else {
            return false
        }
        do {
            try fileManager.removeItem(at: finalURL)
            return true
        } catch {
            return false
        }
    }

    /// Clears all `.rtrp` and `.tmp` files in the spool directory.
    public func clearAll() {
        lock.lock()
        defer { lock.unlock() }
        guard let urls = try? fileManager.contentsOfDirectory(
            at: directoryURL,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        for url in urls where url.pathExtension == "rtrp" || url.pathExtension == "tmp" {
            try? fileManager.removeItem(at: url)
        }
    }
}
