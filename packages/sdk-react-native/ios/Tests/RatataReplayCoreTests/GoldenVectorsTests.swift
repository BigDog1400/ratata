import Foundation
import XCTest
@testable import RatataReplayCore

private struct VectorManifest: Decodable {
    let specVersion: Int
    let protocolName: String
    let valid: [ValidVectorEntry]
    let invalid: [InvalidVectorEntry]

    enum CodingKeys: String, CodingKey {
        case specVersion = "spec_version"
        case protocolName = "protocol"
        case valid
        case invalid
    }
}

private struct ValidVectorEntry: Decodable {
    let name: String
    let file: String
    let expectedJson: String
    let fileBytes: Int
    let fileSha256: String
    let uncompressedLen: Int
    let compressedLen: Int
    let uncompressedPayloadSha256: String
    let compression: String
    let captureMode: String
    let hasCrc32: Bool
    let deterministicWireBytes: Bool

    enum CodingKeys: String, CodingKey {
        case name, file
        case expectedJson = "expected_json"
        case fileBytes = "file_bytes"
        case fileSha256 = "file_sha256"
        case uncompressedLen = "uncompressed_len"
        case compressedLen = "compressed_len"
        case uncompressedPayloadSha256 = "uncompressed_payload_sha256"
        case compression
        case captureMode = "capture_mode"
        case hasCrc32 = "has_crc32"
        case deterministicWireBytes = "deterministic_wire_bytes"
    }
}

private struct InvalidVectorEntry: Decodable {
    let name: String
    let file: String
    let fileBytes: Int
    let fileSha256: String
    let expectedError: String

    enum CodingKeys: String, CodingKey {
        case name, file
        case fileBytes = "file_bytes"
        case fileSha256 = "file_sha256"
        case expectedError = "expected_error"
    }
}

final class GoldenVectorsTests: XCTestCase {
    private func vectorsDirectoryURL() -> URL {
        // #filePath = .../packages/sdk-react-native/ios/Tests/RatataReplayCoreTests/GoldenVectorsTests.swift
        let thisFile = URL(fileURLWithPath: #filePath)
        let repoRoot = thisFile
            .deletingLastPathComponent() // RatataReplayCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // ios
            .deletingLastPathComponent() // sdk-react-native
            .deletingLastPathComponent() // packages
            .deletingLastPathComponent() // repo root
        return repoRoot.appendingPathComponent("spec/rtrp-vectors", isDirectory: true)
    }

    func testAll20GoldenVectorsBitExactParity() throws {
        let dir = vectorsDirectoryURL()
        let manifestURL = dir.appendingPathComponent("manifest.json")
        let manifestData = try Data(contentsOf: manifestURL)
        let manifest = try JSONDecoder().decode(VectorManifest.self, from: manifestData)

        XCTAssertEqual(manifest.specVersion, 1)
        XCTAssertEqual(manifest.protocolName, "RTRP")
        XCTAssertEqual(manifest.valid.count, 6, "Expected 6 valid golden vectors")
        XCTAssertEqual(manifest.invalid.count, 14, "Expected 14 invalid golden vectors")

        // ---------------------------------------------------------------------
        // 6 Valid Vectors
        // ---------------------------------------------------------------------
        for entry in manifest.valid {
            let fileURL = dir.appendingPathComponent(entry.file)
            let rawBytes = [UInt8](try Data(contentsOf: fileURL))

            XCTAssertEqual(rawBytes.count, entry.fileBytes, "[\(entry.name)] file byte count mismatch")
            XCTAssertEqual(RtrpSha256.hexDigest(rawBytes), entry.fileSha256, "[\(entry.name)] file SHA-256 mismatch")

            let detailed = try RtrpCodec.decodeChunkDetailed(rawBytes)
            XCTAssertEqual(Int(detailed.wireHeader.uncompressedLen), entry.uncompressedLen, "[\(entry.name)] uncompressed_len")
            XCTAssertEqual(Int(detailed.wireHeader.compressedLen), entry.compressedLen, "[\(entry.name)] compressed_len")
            XCTAssertEqual(detailed.chunk.header.compression.rawValue, entry.compression, "[\(entry.name)] compression")
            XCTAssertEqual(detailed.chunk.header.captureMode.rawValue, entry.captureMode, "[\(entry.name)] capture_mode")
            XCTAssertEqual(detailed.chunk.header.hasCrc32, entry.hasCrc32, "[\(entry.name)] has_crc32")
            XCTAssertEqual(
                RtrpSha256.hexDigest(detailed.rawPayload),
                entry.uncompressedPayloadSha256,
                "[\(entry.name)] uncompressed payload SHA-256 mismatch"
            )

            let expectedJsonURL = dir.appendingPathComponent(entry.expectedJson)
            let expectedJsonData = try Data(contentsOf: expectedJsonURL)
            let expectedChunk = try JSONDecoder().decode(RtrpChunk.self, from: expectedJsonData)
            XCTAssertEqual(detailed.chunk, expectedChunk, "[\(entry.name)] decoded AST != expected.json")

            // Re-encode verification
            let reencoded = try RtrpCodec.encodeChunk(detailed.chunk)
            if entry.deterministicWireBytes {
                XCTAssertEqual(reencoded, rawBytes, "[\(entry.name)] deterministic wire bytes must match bit-for-bit")
            } else {
                let redecoded = try RtrpCodec.decodeChunkDetailed(reencoded)
                XCTAssertEqual(
                    RtrpSha256.hexDigest(redecoded.rawPayload),
                    entry.uncompressedPayloadSha256,
                    "[\(entry.name)] re-encoded decompressed payload SHA-256 mismatch"
                )
                XCTAssertEqual(redecoded.chunk, expectedChunk, "[\(entry.name)] re-encoded AST mismatch")
            }
        }

        // ---------------------------------------------------------------------
        // 14 Invalid Vectors
        // ---------------------------------------------------------------------
        for entry in manifest.invalid {
            let fileURL = dir.appendingPathComponent(entry.file)
            let rawBytes = [UInt8](try Data(contentsOf: fileURL))

            XCTAssertEqual(rawBytes.count, entry.fileBytes, "[\(entry.name)] invalid file byte count mismatch")
            XCTAssertEqual(RtrpSha256.hexDigest(rawBytes), entry.fileSha256, "[\(entry.name)] invalid file SHA-256 mismatch")

            do {
                _ = try RtrpCodec.decodeChunk(rawBytes)
                XCTFail("[\(entry.name)] expected error '\(entry.expectedError)', but decode succeeded")
            } catch let err as RtrpError {
                XCTAssertEqual(
                    err.code.rawValue,
                    entry.expectedError,
                    "[\(entry.name)] expected error '\(entry.expectedError)', got '\(err.code.rawValue)' (\(err.message))"
                )
            } catch {
                XCTFail("[\(entry.name)] unexpected non-RtrpError thrown: \(error)")
            }
        }
    }
}
