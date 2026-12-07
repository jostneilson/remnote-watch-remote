import Foundation

// Mirrors shared/protocol.ts.

public enum Phase: String, Codable, Sendable { case none, front, revealed, mc, mcVerdict, other, done }
public enum Rating: String, Codable, Sendable, CaseIterable { case again, hard, good, easy }
public enum Verdict: String, Codable, Sendable { case correct, wrong }
public enum CommandStatus: String, Codable, Sendable { case applied, stale, failed, offline, unknown }

public struct CardState: Codable, Equatable, Sendable {
    public var phase: Phase
    public var cardKey: String
    public var optionCount: Int
    public var verdict: Verdict?
    public var canUndo: Bool
    public init(phase: Phase, cardKey: String, optionCount: Int = 0, verdict: Verdict? = nil, canUndo: Bool = false) {
        self.phase = phase; self.cardKey = cardKey; self.optionCount = optionCount; self.verdict = verdict; self.canUndo = canUndo
    }
}

public struct Device: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public init(id: String, name: String) { self.id = id; self.name = name }
}

public struct RemoteView: Codable, Equatable, Sendable {
    public var seq: Int
    public var deviceId: String?
    public var state: CardState?
    public var devices: [Device]
    public init(seq: Int, deviceId: String?, state: CardState?, devices: [Device]) {
        self.seq = seq; self.deviceId = deviceId; self.state = state; self.devices = devices
    }
}

public enum Action: Equatable, Sendable, Encodable {
    case reveal, undo
    case rate(Rating)
    case choose(Int)

    private enum Key: String, CodingKey { case type, rating, option }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        switch self {
        case .reveal: try c.encode("reveal", forKey: .type)
        case .undo: try c.encode("undo", forKey: .type)
        case .rate(let r): try c.encode("rate", forKey: .type); try c.encode(r, forKey: .rating)
        case .choose(let i): try c.encode("choose", forKey: .type); try c.encode(i, forKey: .option)
        }
    }
}

public struct Command: Encodable, Equatable, Sendable {
    public var cmdId: String
    public var cardKey: String
    public var phase: Phase
    public var action: Action
}

public struct CommandReply: Decodable, Sendable {
    public var status: CommandStatus
    public var view: RemoteView
    public init(status: CommandStatus, view: RemoteView) { self.status = status; self.view = view }
}
