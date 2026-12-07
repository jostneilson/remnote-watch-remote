#if DEBUG
import Foundation

/// A pretend study device that behaves like the plugin, so the screens can be tapped through with no network.
actor DemoRelay: RelayClient {
    private var seq = 1
    private var card = 1
    private var phase: Phase
    private var verdict: Verdict?
    private var rated = false

    init(start: Phase) {
        phase = start
        verdict = start == .mcVerdict ? .correct : nil
    }

    private var view: RemoteView {
        RemoteView(seq: seq, deviceId: "demo",
                   state: CardState(phase: phase, cardKey: "demo.\(card)", optionCount: 5, verdict: verdict, canUndo: rated),
                   devices: [Device(id: "demo", name: "Mac")])
    }

    func state(since: Int) async throws -> RemoteView {
        if since == seq { try await Task.sleep(for: .seconds(1)) }
        return view
    }

    func send(_ command: Command) async throws -> CommandReply {
        try await Task.sleep(for: .milliseconds(150))
        guard command.cardKey == "demo.\(card)", command.phase == phase else { return CommandReply(status: .stale, view: view) }
        switch command.action {
        case .reveal: phase = .revealed
        case .choose(let option): phase = .mcVerdict; verdict = option == 0 ? .correct : .wrong
        case .rate: card += 1; phase = card > 3 ? .done : .front; rated = true; verdict = nil
        case .undo: card -= 1; phase = .front; rated = card > 1
        }
        seq += 1
        return CommandReply(status: .applied, view: view)
    }

    func select(deviceId: String) async throws -> RemoteView { view }
}
#endif
