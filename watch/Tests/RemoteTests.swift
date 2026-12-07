import XCTest
@testable import RemoteCore

private final class FakeRelay: RelayClient, @unchecked Sendable {
    var sent: [Command] = []
    var reply: (Command) async throws -> CommandReply = { _ in throw RelayError.server(500) }
    func state(since: Int) async throws -> RemoteView { throw RelayError.unauthorized }
    func send(_ command: Command) async throws -> CommandReply { sent.append(command); return try await reply(command) }
    func select(deviceId: String) async throws -> RemoteView { throw RelayError.server(500) }
}

private func view(_ seq: Int, _ phase: Phase, _ key: String = "k") -> RemoteView {
    RemoteView(seq: seq, deviceId: "d", state: CardState(phase: phase, cardKey: key), devices: [Device(id: "d", name: "Mac")])
}

@MainActor
final class RemoteTests: XCTestCase {
    private var clock = Date(timeIntervalSince1970: 1000)
    private var felt: [Feedback] = []
    private let relay = FakeRelay()

    private func make() -> Remote {
        Remote(client: relay, feedback: { self.felt.append($0) }, now: { self.clock })
    }
    private func settle() { clock += 1 }

    func testSendsWhatWasOnScreen() async {
        let remote = make()
        remote.apply(view(1, .front, "card-1"))
        settle()
        relay.reply = { _ in CommandReply(status: .applied, view: view(2, .revealed, "card-1")) }
        await remote.press(.reveal)
        XCTAssertEqual(relay.sent.map(\.cardKey), ["card-1"])
        XCTAssertEqual(relay.sent.map(\.phase), [.front])
        XCTAssertEqual(felt, [.tap, .success])
    }

    func testSecondTapOfADoubleTapIsIgnoredAfterTheScreenChanges() async {
        let remote = make()
        remote.apply(view(1, .front))
        settle()
        relay.reply = { _ in CommandReply(status: .applied, view: view(2, .revealed)) }
        await remote.press(.reveal)
        clock += 0.1
        await remote.press(.rate(.again)) // lands where Reveal was
        XCTAssertEqual(relay.sent.count, 1)
    }

    func testOlderViewIsDropped() {
        let remote = make()
        remote.apply(view(5, .revealed))
        remote.apply(view(4, .front))
        XCTAssertEqual(remote.state?.phase, .revealed)
    }

    func testNeverReportsSuccessUnlessApplied() async {
        for status in [CommandStatus.stale, .failed, .offline, .unknown] {
            felt = []
            let remote = make()
            remote.apply(view(1, .front))
            settle()
            relay.reply = { _ in CommandReply(status: status, view: view(2, .front)) }
            await remote.press(.reveal)
            XCTAssertEqual(felt, [.tap, .failure], "\(status)")
            XCTAssertNotNil(remote.problem)
        }
    }

    func testNetworkErrorUnlocksAndWarns() async {
        let remote = make()
        remote.apply(view(1, .front))
        settle()
        await remote.press(.reveal)
        XCTAssertNil(remote.pending)
        XCTAssertFalse(remote.reachable)
        XCTAssertEqual(felt.last, .failure)
    }

    func testEncodesActionsLikeTheRelayExpects() throws {
        let data = try JSONEncoder().encode(Action.rate(.hard))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
        XCTAssertEqual(json, ["type": "rate", "rating": "hard"])
    }

    func testHapticLevels() {
        XCTAssertFalse(HapticLevel.everyCard.plays(.tap))
        XCTAssertTrue(HapticLevel.everyCard.plays(.success))
        XCTAssertFalse(HapticLevel.problems.plays(.success))
        XCTAssertTrue(HapticLevel.problems.plays(.failure))
        XCTAssertFalse(HapticLevel.off.plays(.failure))
    }

    func testDeviceChangeIsAnnounced() {
        let remote = make()
        remote.apply(view(1, .front))
        remote.apply(RemoteView(seq: 2, deviceId: "p", state: CardState(phase: .front, cardKey: "x"), devices: [Device(id: "p", name: "iPad")]))
        XCTAssertEqual(remote.notice, "Now on iPad")
        XCTAssertEqual(felt, [.switched])
    }
}
