import Foundation
import XCTest
@testable import RatataReplayCore

final class AtomicDiskSpoolTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("ratata_spool_test_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func testAtomicCommitOrphanCleanupFifoEvictionOversizedRejectionAndPeekAck() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        // Plant orphan .tmp file before init
        let orphanTmp = dir.appendingPathComponent("9999999999999_00000001_000000.tmp")
        try Data([0x01, 0x02, 0x03]).write(to: orphanTmp)
        XCTAssertTrue(FileManager.default.fileExists(atPath: orphanTmp.path))

        // Open spool with 300-byte cap; startup sweep MUST delete orphan .tmp
        let spool = try AtomicDiskSpool(directoryURL: dir, maxBytes: 300)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphanTmp.path), "Startup recovery must sweep orphan .tmp files")

        // Append 3 chunks of 100 bytes each (total = 300 bytes == cap)
        let id1 = try spool.append(bytes: [UInt8](repeating: 0x11, count: 100), timestampMs: 1_000, chunkSeq: 0)
        let id2 = try spool.append(bytes: [UInt8](repeating: 0x22, count: 100), timestampMs: 2_000, chunkSeq: 1)
        let id3 = try spool.append(bytes: [UInt8](repeating: 0x33, count: 100), timestampMs: 3_000, chunkSeq: 2)
        XCTAssertEqual(spool.stats().chunks, 3)
        XCTAssertEqual(spool.stats().bytes, 300)

        // Verify zero leftover .tmp files exist after atomic commits
        let dirFiles = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
        XCTAssertTrue(dirFiles.allSatisfy { $0.pathExtension == "rtrp" })

        // Oversized single chunk (> maxBytes) MUST reject WITHOUT wiping existing 3 chunks!
        do {
            _ = try spool.append(bytes: [UInt8](repeating: 0xFF, count: 301), timestampMs: 4_000, chunkSeq: 3)
            XCTFail("Expected chunkExceedsMaxBytes error")
        } catch let err as AtomicSpoolError {
            XCTAssertEqual(err, .chunkExceedsMaxBytes(chunkBytes: 301, maxBytes: 300))
        }
        XCTAssertEqual(spool.stats().chunks, 3, "Oversized chunk must NOT wipe existing spool")
        XCTAssertEqual(spool.stats().bytes, 300)

        // Append 4th 100-byte chunk -> MUST evict oldest (id1) FIFO, keeping id2, id3, id4!
        let id4 = try spool.append(bytes: [UInt8](repeating: 0x44, count: 100), timestampMs: 5_000, chunkSeq: 3)
        XCTAssertEqual(spool.stats().chunks, 3)
        XCTAssertEqual(spool.stats().bytes, 300)

        // Non-destructive peekOldest returns oldest FIFO without deleting
        let peek1 = spool.peekOldest(maxChunks: 2)
        XCTAssertEqual(peek1.map(\.chunkId), [id2, id3])
        XCTAssertEqual(spool.stats().chunks, 3, "peekOldest must be non-destructive")

        // Path traversal ack rejected
        XCTAssertFalse(spool.ack(chunkId: "../evil"))
        XCTAssertFalse(spool.ack(chunkId: id1), "Already evicted chunk must return false")

        // Ack id2 deletes only id2
        XCTAssertTrue(spool.ack(chunkId: id2))
        XCTAssertEqual(spool.stats().chunks, 2)
        XCTAssertEqual(spool.peekOldest(maxChunks: 10).map(\.chunkId), [id3, id4])
    }

    func testDefaultHardCapIsExact4MiB() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let spool = try AtomicDiskSpool(directoryURL: dir)
        XCTAssertEqual(spool.maxBytes, 4_194_304)
    }

    func testSameMsSessionSwitchFifoAndRestartPreservesAllChunks() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let ts: UInt64 = 1_766_289_600_000
        let spool1 = try AtomicDiskSpool(directoryURL: dir, maxBytes: 10_000)

        // Same-ms session switch: Session A seq 10, 11 followed by Session B seq 0
        let idA10 = try spool1.append(bytes: Array("A:10".utf8), timestampMs: ts, chunkSeq: 10)
        let idA11 = try spool1.append(bytes: Array("A:11".utf8), timestampMs: ts, chunkSeq: 11)
        let idB0 = try spool1.append(bytes: Array("B:0".utf8), timestampMs: ts, chunkSeq: 0)

        let drained1 = spool1.peekOldest(maxChunks: 10)
        XCTAssertEqual(drained1.map(\.chunkId), [idA10, idA11, idB0])
        XCTAssertEqual(drained1.map { String(decoding: $0.bytes, as: UTF8.self) }, ["A:10", "A:11", "B:0"])

        // Re-instantiate spool on the same directory (process restart / resize) with identical (ts, chunkSeq: 0)
        let spool2 = try AtomicDiskSpool(directoryURL: dir, maxBytes: 10_000)
        let idB0Restart = try spool2.append(bytes: Array("B:0:restart".utf8), timestampMs: ts, chunkSeq: 0)
        XCTAssertNotEqual(idB0Restart, idB0, "Restart must advance tieBreaker and never overwrite existing chunks")
        XCTAssertEqual(spool2.stats().chunks, 4)

        let drained2 = spool2.peekOldest(maxChunks: 10)
        XCTAssertEqual(
            drained2.map { String(decoding: $0.bytes, as: UTF8.self) },
            ["A:10", "A:11", "B:0", "B:0:restart"]
        )
    }
}
