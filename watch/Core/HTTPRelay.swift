import Foundation

public struct HTTPRelay: RelayClient {
    public let base: URL
    public var token: String?
    private let session: URLSession

    public init(base: URL, token: String? = nil) {
        self.base = base
        self.token = token
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
    }

    private func call<T: Decodable>(_ path: String, body: (any Encodable)? = nil, timeout: TimeInterval = 8) async throws -> (Int, T?) {
        var request = URLRequest(url: URL(string: path, relativeTo: base)!, timeoutInterval: timeout)
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw RelayError.unauthorized }
        return (status, try? JSONDecoder().decode(T.self, from: data))
    }

    private func value<T: Decodable>(_ path: String, body: (any Encodable)? = nil, timeout: TimeInterval = 8) async throws -> T {
        let (status, value): (Int, T?) = try await call(path, body: body, timeout: timeout)
        guard status == 200, let value else { throw RelayError.server(status) }
        return value
    }

    public func state(since: Int) async throws -> RemoteView { try await value("/watch/state?since=\(since)", timeout: 35) }
    public func send(_ command: Command) async throws -> CommandReply { try await value("/watch/command", body: command) }
    public func select(deviceId: String) async throws -> RemoteView { try await value("/watch/select", body: ["deviceId": deviceId]) }

    private struct Done: Decodable { var ok: Bool }
    /// Tells the relay to forget this pairing so the token cannot be used again.
    public func unpair() async throws { let _: Done = try await value("/watch/unpair", body: [String: String]()) }

    // MARK: pairing

    public struct PairingCode: Decodable, Sendable { public var code: String; public var pollSecret: String }
    private struct Token: Decodable { var token: String? }
    private struct Empty: Encodable {}

    public func startPairing() async throws -> PairingCode { try await value("/pair/start", body: Empty()) }

    /// nil while the code has not been typed into the plugin yet. Throws once the code is dead.
    public func pollPairing(_ pairing: PairingCode) async throws -> String? {
        let (status, reply): (Int, Token?) = try await call("/pair/poll", body: ["code": pairing.code, "pollSecret": pairing.pollSecret])
        if status == 202 { return nil }
        guard status == 200, let token = reply?.token else { throw RelayError.server(status) }
        return token
    }
}
