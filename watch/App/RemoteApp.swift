import SwiftUI
import WatchKit

@main
struct RemoteApp: App {
    @State private var session = Session()
    var body: some Scene {
        WindowGroup {
            RootView().environment(session)
        }
    }
}

/// Holds the pairing and builds the Remote for it.
@MainActor @Observable
final class Session {
    private(set) var remote: Remote?
    let base: URL

    init() {
        let configured = ProcessInfo.processInfo.environment["RELAY_URL"]
            ?? Bundle.main.object(forInfoDictionaryKey: "RelayURL") as? String
        base = configured.flatMap { $0.isEmpty ? nil : URL(string: $0) } ?? URL(string: "http://localhost:8787")!
        #if DEBUG
        // A pretend study device, for screenshots and UI tests: launch with DEMO=<phase>.
        if let phase = ProcessInfo.processInfo.environment["DEMO"] {
            remote = Remote(client: DemoRelay(start: Phase(rawValue: phase) ?? .front), feedback: Haptics.play)
            return
        }
        #endif
        if let token = Keychain.read() { start(token) }
    }

    func paired(_ token: String) {
        Keychain.save(token)
        start(token)
    }

    func unpair() {
        if let token = Keychain.read() {
            let relay = HTTPRelay(base: base, token: token)
            Task { try? await relay.unpair() }
        }
        Keychain.save(nil)
        remote = nil
    }

    private func start(_ token: String) {
        remote = Remote(client: HTTPRelay(base: base, token: token), feedback: Haptics.play)
    }
}

enum Haptics {
    static let key = "haptics"

    static func play(_ feedback: Feedback) {
        let level = HapticLevel(rawValue: UserDefaults.standard.string(forKey: key) ?? "") ?? .everyCard
        guard level.plays(feedback) else { return }
        let type: WKHapticType = switch feedback {
        case .tap: .click
        // Light, because it happens on every card.
        case .success: .click
        case .finished: .success
        case .failure: .failure
        case .correct: .success
        case .wrong: .retry
        case .switched: .notification
        }
        WKInterfaceDevice.current().play(type)
    }
}

enum Keychain {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "RemNoteRemote",
        kSecAttrAccount as String: "relayToken",
    ]
    static func read() -> String? {
        var item: CFTypeRef?
        let q = query.merging([kSecReturnData as String: true]) { $1 }
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
    static func save(_ token: String?) {
        SecItemDelete(query as CFDictionary)
        guard let token else { return }
        let add = query.merging([
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]) { $1 }
        SecItemAdd(add as CFDictionary, nil)
    }
}
