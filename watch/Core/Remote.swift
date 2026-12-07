import Foundation
import Observation

public enum Feedback: Equatable, Sendable { case tap, success, failure, correct, wrong, switched, finished }

/// The owner's choice of how much the watch should buzz.
public enum HapticLevel: String, CaseIterable, Sendable {
    case everyCard, problems, off

    public func plays(_ feedback: Feedback) -> Bool {
        // A press is already shown on screen; a second buzz per card would be noise.
        if feedback == .tap || self == .off { return false }
        return self == .everyCard || feedback != .success
    }
}

public enum RelayError: Error, Equatable { case unauthorized, server(Int) }

public protocol RelayClient: Sendable {
    func state(since: Int) async throws -> RemoteView
    func send(_ command: Command) async throws -> CommandReply
    func select(deviceId: String) async throws -> RemoteView
}

/// The watch's view of the study session and the rules for pressing buttons.
@MainActor @Observable
public final class Remote {
    /// Taps this soon after the screen changes were aimed at the previous screen.
    public static let guardInterval: TimeInterval = 0.3

    public private(set) var view: RemoteView?
    public private(set) var pending: Action?
    public private(set) var problem: String?
    /// A short message worth showing once, such as a change of study device.
    public private(set) var notice: String?
    public private(set) var reachable = true
    public private(set) var latencies: [TimeInterval] = []

    private let client: RelayClient
    private let feedback: (Feedback) -> Void
    private let now: () -> Date
    private var screenChanged = Date.distantPast

    public init(client: RelayClient, feedback: @escaping (Feedback) -> Void = { _ in }, now: @escaping () -> Date = Date.init) {
        self.client = client
        self.feedback = feedback
        self.now = now
    }

    public var state: CardState? { view?.state }
    public var deviceName: String? { view?.devices.first { $0.id == view?.deviceId }?.name }

    /// Older replies can arrive after newer ones; sequence numbers settle it.
    public func apply(_ next: RemoteView, force: Bool = false) {
        if !force, let current = view, next.seq < current.seq { return }
        let old = view?.state
        // Make a change of study device noticeable: the next tap goes somewhere else.
        if let before = view?.deviceId, let after = next.deviceId, before != after {
            feedback(.switched)
            notice = "Now on \(next.devices.first { $0.id == after }?.name ?? "another device")"
        }
        if old?.phase != next.state?.phase || old?.cardKey != next.state?.cardKey {
            screenChanged = now()
            if next.state?.phase == .mcVerdict { feedback(next.state?.verdict == .correct ? .correct : .wrong) }
            if next.state?.phase == .done && old != nil { feedback(.finished) }
        }
        view = next
    }

    public func press(_ action: Action) async {
        guard pending == nil, let state, now().timeIntervalSince(screenChanged) >= Self.guardInterval else { return }
        let command = Command(cmdId: UUID().uuidString, cardKey: state.cardKey, phase: state.phase, action: action)
        pending = action
        problem = nil
        feedback(.tap)
        let started = now()
        do {
            let reply = try await client.send(command)
            apply(reply.view)
            reachable = true
            switch reply.status {
            case .applied:
                latencies.append(now().timeIntervalSince(started))
                if latencies.count > 200 { latencies.removeFirst() }
                // A verdict or a finished queue already played its own haptic.
                if ![.mcVerdict, .done].contains(reply.view.state?.phase) { feedback(.success) }
            case .stale: fail("Screen changed")
            case .failed: fail("RemNote refused")
            case .offline: fail("No study device")
            case .unknown: fail("Not confirmed")
            }
        } catch {
            fail("Not confirmed")
            reachable = false
        }
        pending = nil
    }

    public func dismissMessages() {
        problem = nil
        notice = nil
    }

    private func fail(_ message: String) {
        problem = message
        feedback(.failure)
    }

    public func select(_ deviceId: String) async {
        if let next = try? await client.select(deviceId: deviceId) { apply(next) }
    }

    /// Long-polls until cancelled. Returns only if the pairing was revoked.
    public func follow() async {
        var since = -1
        var first = true
        while !Task.isCancelled {
            do {
                let next = try await client.state(since: since)
                // The first answer after (re)opening is authoritative even if the relay was reset.
                apply(next, force: first)
                first = false
                since = next.seq
                reachable = true
            } catch RelayError.unauthorized {
                return
            } catch {
                if Task.isCancelled { break }
                reachable = false
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    public func latency(percentile p: Double) -> Int? {
        guard !latencies.isEmpty else { return nil }
        let sorted = latencies.sorted()
        return Int((sorted[min(sorted.count - 1, Int(p * Double(sorted.count)))] * 1000).rounded())
    }
}
