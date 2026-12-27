import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum RtrpUploadError: Error, Equatable, Sendable {
    case invalidEndpoint(String)
    case emptyApiKey
    case httpStatus(Int)
    case transportError(String)
}

/// Pure-Swift binary HTTP uploader for `POST <host>/api/v1/replay/ingest`.
/// Strictly transmits raw binary `RTRP` v1 bytes with `Content-Type: application/vnd.ratata.rtrp+bin`,
/// `X-Ratata-Api-Key`, and `Idempotency-Key: <sessionId>:<windowId>:<chunkSeq>` — NEVER Base64-in-JSON!
public final class RtrpHttpUploader {
    public static let contentTypeBinary = "application/vnd.ratata.rtrp+bin"
    public static let ingestPath = "/api/v1/replay/ingest"

    public typealias HttpTransport = (URLRequest, @escaping (Int?, Error?) -> Void) -> Void

    private let transport: HttpTransport

    public init(transport: HttpTransport? = nil) {
        if let custom = transport {
            self.transport = custom
        } else {
            self.transport = { request, completion in
                let task = URLSession.shared.dataTask(with: request) { _, response, error in
                    if let err = error {
                        completion(nil, err)
                        return
                    }
                    let statusCode = (response as? HTTPURLResponse)?.statusCode
                    completion(statusCode, nil)
                }
                task.resume()
            }
        }
    }

    /// Builds a canonical binary `URLRequest` for raw RTRP v1 chunk ingestion.
    public static func buildRequest(
        host: String,
        apiKey: String,
        sessionId: String,
        windowId: String,
        chunkSeq: UInt32,
        rtrpBytes: [UInt8],
        timeoutInterval: TimeInterval = 15.0
    ) throws -> URLRequest {
        let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHost.isEmpty else {
            throw RtrpUploadError.invalidEndpoint("host is empty")
        }
        guard !apiKey.isEmpty else {
            throw RtrpUploadError.emptyApiKey
        }

        let normalizedBase = trimmedHost.hasSuffix("/") ? String(trimmedHost.dropLast()) : trimmedHost
        let urlString = normalizedBase.hasSuffix(ingestPath) ? normalizedBase : (normalizedBase + ingestPath)
        guard let url = URL(string: urlString), url.scheme != nil, url.host != nil else {
            throw RtrpUploadError.invalidEndpoint(urlString)
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeoutInterval)
        request.httpMethod = "POST"
        request.setValue(contentTypeBinary, forHTTPHeaderField: "Content-Type")
        request.setValue(apiKey, forHTTPHeaderField: "X-Ratata-Api-Key")
        request.setValue("\(sessionId):\(windowId):\(chunkSeq)", forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = Data(rtrpBytes)
        return request
    }

    /// Uploads raw binary `RTRP` v1 bytes to `<host>/api/v1/replay/ingest`.
    public func upload(
        host: String,
        apiKey: String,
        sessionId: String,
        windowId: String,
        chunkSeq: UInt32,
        rtrpBytes: [UInt8],
        completion: @escaping (Result<Int, RtrpUploadError>) -> Void
    ) {
        let request: URLRequest
        do {
            request = try Self.buildRequest(
                host: host,
                apiKey: apiKey,
                sessionId: sessionId,
                windowId: windowId,
                chunkSeq: chunkSeq,
                rtrpBytes: rtrpBytes
            )
        } catch let uploadErr as RtrpUploadError {
            completion(.failure(uploadErr))
            return
        } catch {
            completion(.failure(.transportError(error.localizedDescription)))
            return
        }

        transport(request) { statusCode, error in
            if let err = error {
                completion(.failure(.transportError(err.localizedDescription)))
                return
            }
            guard let code = statusCode else {
                completion(.failure(.transportError("missing HTTP status code")))
                return
            }
            if (200...299).contains(code) {
                completion(.success(code))
            } else {
                completion(.failure(.httpStatus(code)))
            }
        }
    }
}
