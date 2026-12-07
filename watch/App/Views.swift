import SwiftUI

struct RootView: View {
    @Environment(Session.self) private var session
    var body: some View {
        if let remote = session.remote { StudyView(remote: remote) } else { PairingView() }
    }
}

struct PairingView: View {
    @Environment(Session.self) private var session
    @State private var code: String?
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        VStack(spacing: 8) {
            if failed {
                Text("Can't pair right now").font(.footnote).foregroundStyle(.secondary)
                Button("Try again") { attempt += 1 }
            } else if let code {
                Text(code).font(.system(size: 40, weight: .bold, design: .rounded)).monospacedDigit().minimumScaleFactor(0.6)
                Text("Type this into the RemNote plugin's pairing code setting")
                    .font(.footnote).multilineTextAlignment(.center).foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        }
        .task(id: attempt) { await pair() }
    }

    private func pair() async {
        failed = false
        code = nil
        let relay = HTTPRelay(base: session.base)
        do {
            let pairing = try await relay.startPairing()
            code = pairing.code
            let expires = Date().addingTimeInterval(5 * 60)
            while !Task.isCancelled && Date() < expires {
                try await Task.sleep(for: .seconds(2))
                do {
                    if let token = try await relay.pollPairing(pairing) { return session.paired(token) }
                } catch RelayError.server(400) {
                    break // the relay says the code is dead
                } catch {
                    continue // a dropped request must not abandon a code that is being typed in
                }
            }
        } catch {}
        if !Task.isCancelled { failed = true }
    }
}

struct StudyView: View {
    let remote: Remote
    @Environment(Session.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var showInfo = false

    var body: some View {
        NavigationStack {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.horizontal, 2)
                .padding(.bottom, 4)
                // Use the whole screen: bigger targets are easier to hit without looking.
                .ignoresSafeArea(.container, edges: .bottom)
                .opacity(remote.reachable ? 1 : 0.4)
                .animation(.easeOut(duration: 0.15), value: remote.state)
                .overlay(alignment: .bottom) { banner }
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        HoldButton(label: "Devices and settings", symbol: remote.reachable ? deviceSymbol : "wifi.slash") { showInfo = true }
                    }
                    if remote.state?.canUndo == true {
                        ToolbarItem(placement: .topBarTrailing) {
                            HoldButton(label: "Undo", symbol: "arrow.uturn.backward") { press(.undo) }
                        }
                    }
                }
        }
        .task(id: [remote.problem, remote.notice]) {
            try? await Task.sleep(for: .seconds(2.5))
            if !Task.isCancelled { remote.dismissMessages() }
        }
        // Poll only while the screen is lit; raising the wrist starts a fresh request, so it resyncs at once.
        .task(id: scenePhase == .active) {
            guard scenePhase == .active else { return }
            await remote.follow()
            if !Task.isCancelled { session.unpair() }
        }
        .sheet(isPresented: $showInfo) { InfoView(remote: remote) }
        #if DEBUG
        .task { await autopilot() }
        #endif
    }

    private func press(_ action: Action) { Task { await remote.press(action) } }

    private var deviceSymbol: String {
        switch remote.deviceName {
        case "Mac": "laptopcomputer"
        case "iPad": "ipad.landscape"
        default: "ipad.and.iphone"
        }
    }

    @ViewBuilder private var banner: some View {
        if let text = !remote.reachable ? "Reconnecting…" : remote.problem ?? remote.notice {
            Text(text)
                .font(.footnote.bold())
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(remote.problem == nil && remote.reachable ? Color.indigo : .orange, in: Capsule())
                .allowsHitTesting(false)
                .transition(.opacity)
        }
    }

    private var pendingRating: Rating? {
        if case .rate(let rating) = remote.pending { rating } else { nil }
    }

    @ViewBuilder private var content: some View {
        switch remote.state?.phase {
        case .front:
            RevealView(waiting: remote.pending == .reveal) { press(.reveal) }
        case .revealed:
            RatingGrid(suggested: nil, pending: pendingRating) { press(.rate($0)) }
        case .mcVerdict:
            VStack(spacing: 2) {
                let right = remote.state?.verdict == .correct
                Label(right ? "Correct" : "Wrong", systemImage: right ? "checkmark.circle.fill" : "xmark.circle.fill")
                    .font(.footnote.bold()).foregroundStyle(right ? .green : .red)
                RatingGrid(suggested: right ? .good : .again, pending: pendingRating) { press(.rate($0)) }
            }
        case .mc:
            OptionGrid(count: remote.state?.optionCount ?? 0) { press(.choose($0)) }
        case .done:
            Message(symbol: "checkmark.seal.fill", text: "Queue finished")
        case .other:
            Message(symbol: "eye", text: "Check your screen")
        case .some(.none), nil:
            if remote.view?.deviceId == nil {
                Message(symbol: "moon.zzz", text: "Open RemNote on your Mac or iPad")
            } else {
                Message(symbol: "rectangle.stack", text: "Open your flashcard queue on \(remote.deviceName ?? "your device")")
            }
        }
    }

    #if DEBUG
    /// Lets the simulator drive the whole network path without taps: launch with AUTOPILOT=1.
    private func autopilot() async {
        guard ProcessInfo.processInfo.environment["AUTOPILOT"] != nil else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
            switch remote.state?.phase {
            case .front: await remote.press(.reveal)
            case .revealed, .mcVerdict: await remote.press(.rate(.good))
            default: break
            }
        }
    }
    #endif
}

/// Every control shrinks under the finger, so a press is seen before the reply arrives.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.93 : 1)
            .brightness(configuration.isPressed ? 0.15 : 0)
            .animation(.easeOut(duration: 0.08), value: configuration.isPressed)
    }
}

/// A small corner button that needs a deliberate half-second hold, so a stray touch does nothing.
/// A ring fills while holding; a short tap only shows a "Hold" hint.
/// Built as a plain Button whose tap is ignored unless it was held long enough: inside the
/// watch's top bar the system already wraps items in a button, and gesture recognisers there
/// proved unreliable, while a Button's own press tracking works.
struct HoldButton: View {
    static let duration = 0.5
    let label: String
    let symbol: String
    let action: () -> Void
    @State private var hint = false

    var body: some View {
        Button {
            // Reached only through the style below, once the hold is long enough.
            action()
        } label: {
            Image(systemName: symbol).font(.body.weight(.semibold))
        }
        .buttonStyle(HoldStyle(duration: Self.duration, tooShort: showHint))
        .overlay(alignment: .bottom) {
            if hint { Text("Hold").font(.caption2.bold()).fixedSize().offset(y: 16).transition(.opacity).allowsHitTesting(false) }
        }
        .accessibilityLabel(label)
        .accessibilityHint("Press and hold")
    }

    private func showHint() {
        withAnimation { hint = true }
        Task { try? await Task.sleep(for: .seconds(1.2)); withAnimation { hint = false } }
    }
}

/// Lets a press through only if the finger stayed down for `duration`.
private struct HoldStyle: PrimitiveButtonStyle {
    let duration: Double
    let tooShort: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        HoldBody(configuration: configuration, duration: duration, tooShort: tooShort)
    }

    private struct HoldBody: View {
        let configuration: Configuration
        let duration: Double
        let tooShort: () -> Void
        @State private var started: Date?
        @State private var fired = false
        @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver

        var body: some View {
            configuration.label
                .frame(width: 40, height: 40)
                .background(.ultraThinMaterial, in: Circle())
                .overlay {
                    Circle()
                        .trim(from: 0, to: started == nil ? 0 : 1)
                        .stroke(.white, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .animation(started == nil ? .easeOut(duration: 0.15) : .linear(duration: duration), value: started)
                }
                .scaleEffect(started == nil ? 1 : 1.12)
                .animation(.easeOut(duration: 0.15), value: started)
                .contentShape(Circle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            if started == nil {
                                let begin = Date()
                                started = begin
                                fired = false
                                Task {
                                    try? await Task.sleep(for: .seconds(duration))
                                    // Still the same press, still on the button: act now, without waiting for release.
                                    if started == begin && !fired { fired = true; configuration.trigger() }
                                }
                            }
                            if hypot(value.translation.width, value.translation.height) > 15 { started = nil }
                        }
                        .onEnded { _ in
                            if !fired && started != nil { tooShort() }
                            started = nil
                        }
                )
                // VoiceOver's double tap is already deliberate.
                .accessibilityAction { configuration.trigger() }
        }
    }
}

struct RevealView: View {
    let waiting: Bool
    let reveal: () -> Void
    @AppStorage("crownReveal") private var crownReveal = true
    @State private var crown = 0.0

    var body: some View {
        Button(action: reveal) {
            VStack(spacing: 6) {
                Image(systemName: "eye.fill").font(.title2)
                Text("Reveal").font(.title2.bold())
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.indigo.gradient, in: RoundedRectangle(cornerRadius: 28))
            .opacity(waiting ? 0.55 : 1)
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel("Reveal")
        // A deliberate turn of the crown also reveals.
        .focusable(crownReveal)
        .digitalCrownRotation($crown, from: -100, through: 100, by: 1, sensitivity: .low, isContinuous: false, isHapticFeedbackEnabled: false)
        .onChange(of: crown) { _, value in
            if crownReveal && abs(value) >= 3 { crown = 0; reveal() }
        }
    }
}

extension Rating {
    var title: String { rawValue.capitalized }
    var color: Color {
        switch self {
        case .again: .red
        case .hard: .orange
        case .good: .green
        case .easy: .blue
        }
    }
}

struct RatingGrid: View {
    let suggested: Rating?
    let pending: Rating?
    let rate: (Rating) -> Void

    var body: some View {
        Grid(horizontalSpacing: 4, verticalSpacing: 4) {
            GridRow { tile(.again); tile(.hard) }
            GridRow { tile(.good); tile(.easy) }
        }
    }

    private func tile(_ rating: Rating) -> some View {
        Button { rate(rating) } label: {
            Text(rating.title)
                .font(.headline)
                .minimumScaleFactor(0.6)
                .lineLimit(1)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(rating.color.opacity(suggested == nil || suggested == rating ? 0.85 : 0.35).gradient,
                            in: RoundedRectangle(cornerRadius: 18))
                .overlay {
                    if (pending ?? suggested) == rating { RoundedRectangle(cornerRadius: 18).stroke(.white, lineWidth: 2.5) }
                }
                // While sending, the chosen tile stays lit and the others step back.
                .opacity(pending == nil || pending == rating ? 1 : 0.3)
        }
        .buttonStyle(PressStyle())
    }
}

struct OptionGrid: View {
    let count: Int
    let choose: (Int) -> Void
    private let letters = Array("ABCDEFGHIJKL")

    var body: some View {
        let columns = count > 6 ? 3 : 2
        let rows = stride(from: 0, to: min(count, letters.count), by: columns).map { start in
            Array(start..<min(start + columns, count))
        }
        VStack(spacing: 4) {
            ForEach(rows, id: \.self) { row in
                HStack(spacing: 4) {
                    ForEach(row, id: \.self) { index in
                        Button { choose(index) } label: {
                            Text(String(letters[index]))
                                .font(.title3.bold())
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .background(Color.indigo.opacity(0.55).gradient, in: RoundedRectangle(cornerRadius: 18))
                        }
                        .buttonStyle(PressStyle())
                    }
                }
            }
        }
    }
}

struct Message: View {
    let symbol: String
    let text: String
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: symbol).font(.title2).foregroundStyle(.indigo)
            Text(text).font(.footnote).multilineTextAlignment(.center).foregroundStyle(.secondary)
        }
    }
}

struct InfoView: View {
    let remote: Remote
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var confirmUnpair = false
    @AppStorage(Haptics.key) private var haptics = HapticLevel.everyCard.rawValue
    @AppStorage("crownReveal") private var crownReveal = true

    var body: some View {
        List {
            Section("Control") {
                ForEach(remote.view?.devices ?? []) { device in
                    Button {
                        Task { await remote.select(device.id); dismiss() }
                    } label: {
                        HStack {
                            Text(device.name)
                            Spacer()
                            if device.id == remote.view?.deviceId { Image(systemName: "checkmark").foregroundStyle(.green) }
                        }
                    }
                }
                if remote.view?.devices.isEmpty != false { Text("No device connected").foregroundStyle(.secondary) }
            }
            Section("Feel") {
                Picker("Haptics", selection: $haptics) {
                    Text("Every card").tag(HapticLevel.everyCard.rawValue)
                    Text("Only alerts").tag(HapticLevel.problems.rawValue)
                    Text("Off").tag(HapticLevel.off.rawValue)
                }
                Toggle("Crown reveals", isOn: $crownReveal)
            }
            Section("Speed") {
                if let median = remote.latency(percentile: 0.5), let slow = remote.latency(percentile: 0.95) {
                    Text("\(remote.latencies.count) taps\nmedian \(median) ms\nslowest 5% \(slow) ms").font(.footnote)
                } else {
                    Text("No taps yet").foregroundStyle(.secondary)
                }
            }
            Button("Unpair", role: .destructive) { confirmUnpair = true }
        }
        .confirmationDialog("Unpair this watch?", isPresented: $confirmUnpair) {
            Button("Unpair", role: .destructive) { session.unpair() }
        }
    }
}
