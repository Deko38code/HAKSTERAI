import AppKit
import IOKit
import SwiftUI

/// The app: a small panel that is never in the picture sent, the microphone, and Esc to stop.
/// Where the server is comes from ~/live/endpoint.json: {"relay": "host:port", "key": "..."}; serve.sh writes it.
@MainActor final class Model: ObservableObject {
    enum State: String { case connecting = "connecting", ready = "listening", working = "working", off = "paused", lost = "no server" }
    @Published var state = State.off { didSet { Overlay.shared.working(state == .working) } }      // paused until you press play: nothing is sent, nothing is clicked
    var testWindow: pid_t?, testSound: String?
    @Published var words = "" { didSet { fade() } }        // what was asked, or what it answers: under the pill for a while
    @Published var action = ""
    @Published var ms = ""
    @Published var typed = ""
    @Published var mic = true
    @Published var problem = ""
    @Published var level = 0.0                                // how loud the microphone is, 0...1
    @Published var result = "" { didSet { if !result.isEmpty { words = "" }; keepResult() } }   // what it did or found, once it is done: under the pill until the next request, or 20 s
    @Published var failed = false
    var listening: Bool { state != .off && mic }
    var chip: (String, Bool)? { !problem.isEmpty ? (problem, true) : words.isEmpty ? nil : (words, false) }
    private var fading: DispatchWorkItem?, resultFading: DispatchWorkItem?
    private(set) var pending: String?
    private func keepResult() { resultFading?.cancel(); guard !result.isEmpty else { return }; let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.result = "" } }; resultFading = w; DispatchQueue.main.asyncAfter(deadline: .now() + 20, execute: w) }
    /// done!"text", fail!"text", answer!"text": what to tell the user at the end, and whether it failed.
    static func ending(_ ril: String) -> (String, Bool)? {
        var r = RilReader(), last: Step?; for x in r.feed(Substring(ril)) { last = x }
        guard case .event(let n, let a, _)? = last, ["done", "fail", "answer"].contains(n) else { return nil }
        let t = (a.first ?? "").trimmingCharacters(in: .whitespacesAndNewlines); return (t.isEmpty ? (n == "fail" ? "Could not do it" : "Done") : t, n == "fail")
    }
    private func fade() {
        fading?.cancel(); guard !words.isEmpty else { return }
        let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { guard let self else { return }; if self.state == .working { self.fade() } else { self.words = "" } } }
        fading = w; DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: w)
    }
    private var fresh = true, early: [(Data, Double)] = []     // sound from before the connection is up
    private let eyes = Eyes(), ears = Ears(); private var hands: Hands!, session: Session?, key: StopKey?
    private var endpoint: [String: String] { (try? JSONSerialization.jsonObject(with: Data(contentsOf: FileManager.default.homeDirectoryForCurrentUser.appending(path: "live/endpoint.json")))) as? [String: String] ?? [:] }

    func start() {
        hands = Hands(area: { [eyes] in eyes.area }, pid: testWindow); let d = UserDefaults.standard
        // the agent's own cursor and drawings (defaults: overlay, keep_pointer, lead ms, glide ms)
        hands.keepPointer = testWindow == nil && d.object(forKey: "keep_pointer") as? Bool ?? true; hands.lead = d.object(forKey: "lead") as? Double ?? 0; Overlay.shared.glide = (d.object(forKey: "glide") as? Double ?? 120) / 1000
        if hands.keepPointer { let h = hands!; Eyes.agent = { h.pointer } }
        if d.object(forKey: "overlay") as? Bool ?? true { hands.show = { n, p, t in MainActor.assumeIsolated { Overlay.shared.act(n, p, t) } } }
        ears.limit = UserDefaults.standard.object(forKey: "silence") as? Double ?? 200
        if !CGPreflightScreenCaptureAccess() { CGRequestScreenCaptureAccess() }
        if !AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) { problem = "Allow Live under Privacy & Security: Accessibility, then start it again" }
        ears.onWords = { w in Task { @MainActor in if self.listening { self.words = w } } }
        ears.onSentence = { t, last, end in Task { @MainActor in if self.listening { self.say(t, at: end) } } }
        ears.local = UserDefaults.standard.string(forKey: "voice") == "mac"; ears.onPcm = { d, t in Task { @MainActor in guard self.listening else { return }; self.level = min(1, Model.loudness(d) / 5000); if let s = self.session { for (d, t) in self.early { s.audio(d, t) }; self.early = []; s.audio(d, t) } else { self.early.append((d, t)); if self.early.count > 500 { self.early.removeFirst() } } } }
        key = StopKey { [weak self] in self?.stop() }
        eyes.onBlind = { [weak self] in Task { @MainActor in self?.seeAgain() } }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.seeAgain(); if opt("shots") == nil, let p = LiveApp.panel, !NSScreen.screens.contains(where: { $0.visibleFrame.intersects(p.frame) }) { LiveApp.home() } } }
        ears.onDead = { [weak self] d in Task { @MainActor in guard let self, self.running, self.listening else { return }; self.micSays(d ? (Model.lidClosed ? "The microphone is off: the Mac's lid is closed. Open it, or choose another microphone. Typing works." : "The microphone gives no sound at all. Typing works.") : nil) } }
        ears.onDevice = { [weak self] in Task { @MainActor in guard let self, self.running, self.listening, self.testSound == nil else { return }; self.deaf(); self.hear() } }
    }
    private var running = false, screenReady = false
    private var connectionEpoch = 0
    /// A typed request can start screen capture while the microphone stays off.
    private func open() async {
        guard !running, state != .off else { return }
        let epoch = connectionEpoch
        running = true
        do { try await eyes.start(window: testWindow) }
        catch {
            guard epoch == connectionEpoch else { return }
            shut()
            state = .off
            pending = nil
            problem = "Allow Live under Privacy & Security: Screen Recording, then start it again"
            return
        }
        guard running, state != .off, epoch == connectionEpoch else { return }
        if problem.hasPrefix("Allow Live under Privacy & Security: Screen Recording") { problem = "" }
        Overlay.shared.cover(eyes.area)
        screenReady = true
        hear()
    }
    private var micTask: Task<Void, Never>?, micTurn = 0
    private static var lidClosed: Bool { let s = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain")); defer { IOObjectRelease(s) }; return IORegistryEntryCreateCFProperty(s, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool ?? false }
    /// The microphone starts, and stops, on its own: a device that does not answer (seen: 10 s, then an error) holds up nothing else. Tried again until it works or the user pauses.
    static func allowsVoice(local: Bool, endpoint: [String: String]) -> Bool {
        local || endpoint["asr"] != "0"
    }
    private func hear() {
        guard running, screenReady, listening else { return }
        guard Model.allowsVoice(local: ears.local, endpoint: endpoint) else {
            mic = false
            micSays("The microphone is unavailable on this server. Typing works.")
            return
        }
        micTurn += 1; let mine = micTurn, before = micTask, e = ears, f = testSound.map { URL(fileURLWithPath: $0) }
        micTask = Task.detached {
            await before?.value
            while await self.wantsMic(mine) {
                do { try await e.start(file: f); await self.micSays(nil); return } catch { await self.micSays("The microphone does not start, trying again. Typing works."); e.stop(); try? await Task.sleep(for: .seconds(1)) }
            }
        }
    }
    private func deaf() { micTurn += 1; let before = micTask, e = ears; micTask = Task.detached { await before?.value; e.stop() } }
    private func wantsMic(_ n: Int) -> Bool { running && screenReady && listening && n == micTurn }
    private func micSays(_ t: String?) { if let t { problem = t } else if problem.hasPrefix("The microphone") { problem = "" } }
    private var seeTurn = 0
    /// A display came or went (a lid, a monitor, another resolution), or the capture has ended: the picture and the place of a click no longer belong together. What is pending is dropped,
    /// and it looks afresh, until that works or the user pauses.
    private func seeAgain() {
        guard running, screenReady else { return }; seeTurn += 1; let mine = seeTurn; hands.drop(); eyes.stop()
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(400))                                       // (such changes come in several steps)
            while running, mine == seeTurn {
                do {
                    try await eyes.start(window: testWindow)
                    guard running, mine == seeTurn else { return }
                    Overlay.shared.cover(eyes.area)
                    if problem.hasPrefix("The screen") { problem = "" }
                    return
                } catch {
                    guard running, mine == seeTurn else { return }
                    eyes.stop()
                    problem = "The screen cannot be seen just now, trying again."
                    try? await Task.sleep(for: .seconds(1))
                }
            }
        }
    }
    var seen: String { "\(eyes.came) pictures of \(Int(eyes.area.width))x\(Int(eyes.area.height))" }
    func testLoss() { eyes.blind() }
    /// Paused: the screen is not captured and the microphone is let go.
    static func loudness(_ d: Data) -> Double { d.withUnsafeBytes { b in let v = b.bindMemory(to: Int16.self); var s = 0.0; for x in v { s += Double(x) * Double(x) }; return (s / Double(max(1, v.count))).squareRoot() } }
    private func shut() {
        guard running else { return }
        running = false
        screenReady = false
        seeTurn += 1
        Overlay.shared.reset()
        level = 0
        eyes.stop()
        deaf()
        early.removeAll()
        micSays(nil)
    }
    private func connect() {
        guard state != .off else { return }
        let e = endpoint
        if !Model.allowsVoice(local: ears.local, endpoint: e) && mic { mute() }
        guard let relay = opt("relay") ?? e["relay"] else { state = .lost; retry(); return }; state = .connecting; setenv("LIVE_KEY", e["key"] ?? "", 1)
        let eyes = eyes, hands = hands!, epoch = connectionEpoch
        Task.detached {
            let s = Session(relay: relay, eyes: eyes, hands: hands)
            await self.connected(s, epoch: epoch)
        }
    }
    private func connected(_ connection: Session?, epoch: Int) {
        guard state == .connecting, connectionEpoch == epoch else {
            connection?.close(inBackground: true)
            return
        }
        guard let s = connection else { state = .lost; retry(); return }
        session = s
        state = .ready
        ms = String(format: "%.0f ms away", s.rtt)
        // An event queued on the old connection must not change a paused or
        // reconnected panel. Check identity inside each main-actor task.
        s.onClosed = { [weak s] in Task { @MainActor in
            guard let s, self.session === s else { return }
            self.session = nil
            s.close(inBackground: true)
            self.state = .lost
            self.retry()
        } }
        s.onAction = { [weak s] _, text, fin in Task { @MainActor in
            guard let s, self.session === s else { return }
            if text != "«noop!»" { self.action = text }
            if fin {
                self.state = ["done!", "fail!", "answer!"].contains { text.contains($0) } ? .ready : .working
                if let e = Model.ending(text) { self.failed = e.1; self.result = e.0 }
            }
        } }
        s.onWords = { [weak s] w in Task { @MainActor in
            guard let s, self.session === s else { return }
            if self.fresh { self.words = ""; self.fresh = false }
            self.words += w
        } }
        s.onHeard = { [weak s] t in Task { @MainActor in
            guard let s, self.session === s else { return }
            self.result = ""; self.words = t; self.fresh = true; self.state = .working
        } }
        s.onStuck = { [weak s] in Task { @MainActor in
            guard let s, self.session === s else { return }
            self.state = .ready
            self.action = "no effect, stopped: " + self.action
        } }
        s.onTurn = { [weak s] t in
            let t = (t["first"] as? Double ?? 0) - max(t["got"] as? Double ?? 0, t["p"] as? Double ?? 0)
            Task { @MainActor in
                guard let s, self.session === s, t > 0 else { return }
                self.ms = String(format: "%.0f ms away, answers in %.0f", s.rtt, t)
            }
        }
        s.start()
        s.ctrl(["after_action": true])
        if let t = pending { pending = nil; say(t) }
    }
    private func retry() {
        let epoch = connectionEpoch
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            if self.session == nil, self.state == .lost, self.connectionEpoch == epoch { self.connect() }
        }
    }
    func say(_ t: String, at: Double = Clock.ms()) { guard !t.isEmpty else { return }; result = ""; words = t; session?.say(t, at: at); if session != nil { state = .working } }
    /// Typed: said at once, or as soon as it is connected (started, without the microphone, if it was paused).
    func send() {
        let t = typed.trimmingCharacters(in: .whitespacesAndNewlines); typed = ""; guard !t.isEmpty else { return }; LiveApp.giveBackKeys()
        if session != nil { say(t) } else { pending = t; result = ""; words = t; if state == .off { mic = false; toggle() } }
    }
    private func mute() {
        mic = false
        level = 0
        early.removeAll()
        deaf()
        micSays(nil)
    }
    func micButton() {
        if state == .off { mic = true; toggle() }
        else if mic { mute() }
        else { mic = true; hear() }
    }
    func close() { if state == .off { NSApp.terminate(nil) } else { toggle() } }
    func stop() {
        // Escape is global, including while the panel is paused. Only a
        // connection failure schedules a retry and can enter .lost.
        guard state != .off else { return }
        pending = nil
        if let session { session.stop(); state = .ready }
        action = "stopped"
        Overlay.shared.reset()
    }
    func toggle() {
        connectionEpoch += 1
        if state == .off {
            let epoch = connectionEpoch
            state = .connecting
            Task {
                guard epoch == connectionEpoch else { return }
                await open()
                guard epoch == connectionEpoch else { return }
                if state == .off { shut() } else { connect() }
            }
        } else {
            let s = session
            session = nil
            state = .off
            pending = nil
            s?.stop()
            shut()
            s?.close(inBackground: true)
        }
    }

}

/// Esc pressed by the user (not by us) stops everything at once, whatever is in front.
final class StopKey {
    private var tap: CFMachPort?; fileprivate let hit: () -> Void
    init(_ hit: @escaping () -> Void) {
        self.hit = hit
        tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: 1 << CGEventType.keyDown.rawValue, callback: { _, _, e, me in
            if e.getIntegerValueField(.keyboardEventKeycode) == 53, e.getIntegerValueField(.eventSourceUserData) != Hands.mark { let m = Unmanaged<StopKey>.fromOpaque(me!).takeUnretainedValue(); DispatchQueue.main.async { m.hit() } }
            return Unmanaged.passUnretained(e) }, userInfo: Unmanaged.passUnretained(self).toOpaque())
        if let tap { CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes); CGEvent.tapEnable(tap: tap, enable: true) }
    }
    var works: Bool { tap != nil }
}

/// The pill at the top of the screen, in glass, as small as it can be: what to do (typed, or said), the microphone, and stop while it works.
/// It widens while you type. Under it, for a while, what was asked or what it answers. The × (on hover) pauses, and quits when paused.
struct Pill: View {
    @ObservedObject var m: Model
    var preview = false                                       // (pictures of it: as if the pointer were on it, and the field in use)
    @FocusState private var focused: Bool
    @State private var hover = false
    private var editing: Bool { focused || (preview && !m.typed.isEmpty) }
    private var wide: Bool { editing || !m.typed.isEmpty }
    private var working: Bool { m.state == .working }
    private let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
    /// How wide a text is on one line, at most `most` (then it wraps): every text here gets a width of its own, or its height comes out as if it were one line.
    static func width(_ s: String, _ f: NSFont, most: CGFloat) -> CGFloat { min(most, ceil((s as NSString).boundingRect(with: CGSize(width: 100_000, height: 100_000), options: [.usesLineFragmentOrigin], attributes: [.font: f]).width) + 2) }
    var body: some View {
        GlassEffectContainer(spacing: 10) {
            VStack(spacing: 8) {
                HStack(alignment: m.typed.count > 44 ? .bottom : .center, spacing: 10) {
                    TextField("", text: $m.typed, prompt: Text("Control computer").foregroundStyle(.white.opacity(0.55)), axis: .vertical).textFieldStyle(.plain).font(.system(size: 14)).foregroundStyle(.white.opacity(0.92))
                        .lineLimit(1...8).focused($focused).focusEffectDisabled().onSubmit { focused = false; m.send() }
                    Button { focused = false; m.micButton(); LiveApp.giveBackKeys() } label: {
                        ZStack {
                            if m.listening { Circle().fill(.white.opacity(0.16)).frame(width: 26, height: 26).scaleEffect(0.75 + m.level * 0.6) }
                            Image(systemName: m.listening ? "mic.fill" : "mic").font(.system(size: 15, weight: .regular)).foregroundStyle(m.listening ? Color.white : Color.white.opacity(0.6))
                        }.frame(width: 26, height: 26).contentShape(Circle())
                    }.buttonStyle(.plain).help(m.listening ? "Stop listening" : "Talk")
                    if working {
                        Button { m.stop() } label: { RoundedRectangle(cornerRadius: 2.5, style: .continuous).fill(.black).frame(width: 9, height: 9).frame(width: 26, height: 26).background(Circle().fill(.white)) }
                            .buttonStyle(.plain).help("Stop (Esc)").transition(.scale(scale: 0.6).combined(with: .opacity))
                    }
                }
                .padding(.leading, 16).padding(.trailing, working ? 7 : 10).padding(.vertical, 7).frame(width: wide ? 430 : 250).frame(minHeight: 40)
                .contentShape(shape).onTapGesture { LiveApp.panel?.makeKey(); focused = true }
                .background(shape.fill(.black.opacity(0.42))).glassEffect(.regular.tint(.black.opacity(0.5)), in: shape)
                .overlay(shape.strokeBorder(Color(red: 0.15, green: 0.45, blue: 0.86), lineWidth: 2).opacity(editing ? 1 : 0))
                .overlay(alignment: .topLeading) {
                    if hover || preview {
                        Button { m.close() } label: { Image(systemName: "xmark").font(.system(size: 9, weight: .semibold)).foregroundStyle(.white.opacity(0.8)).frame(width: 22, height: 22).contentShape(Circle()) }
                            .buttonStyle(.plain).background(Circle().fill(.black.opacity(0.42))).glassEffect(.regular.tint(.black.opacity(0.5)), in: Circle()).offset(x: -7, y: -7).help(m.state == .off ? "Quit Live" : "Pause: nothing leaves this Mac")
                            .transition(.opacity)
                    }
                }
                .onHover { h in withAnimation(.easeOut(duration: 0.12)) { hover = h } }.help(m.ms)
                if !m.result.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: m.failed ? "exclamationmark.circle.fill" : "checkmark.circle.fill").font(.system(size: 13)).foregroundStyle(m.failed ? Color.orange : Color.green)
                        Text(m.result).font(.system(size: 13, weight: .medium)).foregroundStyle(.white.opacity(0.92)).lineLimit(14).multilineTextAlignment(.leading).textSelection(.enabled)
                            .frame(width: Pill.width(m.result, .systemFont(ofSize: 13, weight: .medium), most: 330), alignment: .leading).fixedSize(horizontal: false, vertical: true)
                        Button { m.result = "" } label: { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(.white.opacity(0.6)).frame(width: 16, height: 16).contentShape(Circle()) }
                            .buttonStyle(.plain).help("Close").alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
                    }
                    .padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 10)
                    .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(.black.opacity(0.42))).glassEffect(.regular.tint(.black.opacity(0.5)), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .transition(.opacity.combined(with: .offset(y: -6)))
                } else if let c = m.chip {
                    Text(c.0).font(.system(size: 12, weight: .semibold)).foregroundStyle(c.1 ? Color.orange : Color.white.opacity(0.85)).lineLimit(4).truncationMode(.tail).multilineTextAlignment(.center)
                        .frame(width: Pill.width(c.0, .systemFont(ofSize: 12, weight: .semibold), most: 350)).fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14).padding(.vertical, 6).background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(.black.opacity(0.42))).glassEffect(.regular.tint(.black.opacity(0.5)), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .transition(.opacity.combined(with: .offset(y: -6)))
                }
            }
            .padding(14)
        }
        .fixedSize().onGeometryChange(for: CGSize.self, of: { $0.size }) { s in if !preview { LiveApp.fit(s) } }
        .environment(\.colorScheme, .dark)
        .animation(.spring(response: 0.32, dampingFraction: 0.86), value: wide).animation(.spring(response: 0.3, dampingFraction: 0.8), value: working).animation(.easeOut(duration: 0.2), value: m.chip?.0).animation(.easeOut(duration: 0.2), value: m.result)
        .contextMenu { Button("Quit Live") { NSApp.terminate(nil) } }
    }
}

final class KeyPanel: NSPanel { override var canBecomeKey: Bool { true } }
@MainActor enum LiveApp {
    static let model = Model(); static var panel: KeyPanel?
    /// The pill's place: the middle of its top edge, which stays where it is while it grows and shrinks.
    static var anchor = CGPoint.zero
    static func home() { let s = NSScreen.screens[0].visibleFrame; anchor = CGPoint(x: s.midX, y: s.maxY - 2); place() }
    static func place() { if let p = panel { fit(p.frame.size) } }
    /// The window as large as what is in it, no larger (around it, clicks go to what is below), its top edge where it was.
    /// It grows at once, and shrinks only once the pill has (its animations take up to 0.4 s): smaller at once, it would cut the pill.
    static func fit(_ s: CGSize) {
        guard let p = panel else { return }; shrink?.cancel()
        func set(_ s: CGSize) { let f = CGRect(x: (anchor.x - s.width / 2).rounded(), y: (anchor.y - s.height).rounded(), width: s.width, height: s.height); if p.frame != f { p.setFrame(f, display: true) } }
        let now = CGSize(width: max(s.width, p.frame.width), height: max(s.height, p.frame.height)); set(now)
        if now != s { let w = DispatchWorkItem { MainActor.assumeIsolated { set(s) } }; shrink = w; DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: w) }
    }
    private static var shrink: DispatchWorkItem?
    /// After typing into the pill, the keyboard goes back to the app in front (where the agent types next).
    static func giveBackKeys() { guard let p = panel, p.isKeyWindow else { return }; p.orderOut(nil); p.orderFrontRegardless() }
    /// The pill's window: as large as the pill, at the top in the middle, on every space, and beside whatever app is in front (with Stage Manager on,
    /// a window of an app not on the stage is made all but transparent: the pill vanished as soon as another app came to the front).
    static func makePanel(level: NSWindow.Level = .statusBar) -> KeyPanel {
        let p = KeyPanel(contentRect: .init(x: 0, y: 0, width: 278, height: 68), styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false); let v = NSHostingView(rootView: Pill(m: model)); v.sizingOptions = []
        p.contentView = v; p.isOpaque = false; p.backgroundColor = .clear; p.hasShadow = false; p.level = level; p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications]; p.isMovableByWindowBackground = true; p.hidesOnDeactivate = false; p.becomesKeyOnlyIfNeeded = true
        panel = p; home(); p.appearance = NSAppearance(named: .darkAqua)
        NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: p, queue: .main) { _ in MainActor.assumeIsolated { anchor = CGPoint(x: p.frame.midX, y: p.frame.maxY) } }
        return p
    }
    static func run() {
        let app = NSApplication.shared; app.setActivationPolicy(.accessory); model.testWindow = opt("window").flatMap { pid_t($0) }; model.testSound = opt("hear")
        let p = makePanel(); let v = p.contentView!
        if opt("shots") == nil && !args.contains("--fuzz") { p.orderFrontRegardless() }; panel = p; model.start()
        if args.contains("--fuzz"), let w = model.testWindow, let i = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]])?.first(where: { $0[kCGWindowOwnerPID as String] as? pid_t == w && (($0[kCGWindowBounds as String] as? [String: Double])?["Width"] ?? 0) > 200 }), let r = CGRect(dictionaryRepresentation: i[kCGWindowBounds as String] as! CFDictionary) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { Fuzz.run(pid: w, area: r, count: Int(num("count", 3000))) { exit(0) } }
        }
        if let d = opt("shots") {                              // a test: play at once, off the screen, the panel saved as a picture now and then
            p.setFrameOrigin(.init(x: -5000, y: -5000)); p.orderFrontRegardless(); model.toggle(); var k = 0
            Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in MainActor.assumeIsolated { k += 1; if let r = v.bitmapImageRepForCachingDisplay(in: v.bounds) { v.cacheDisplay(in: v.bounds, to: r); try? r.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(d)/panel\(k).png")) }
                if args.contains("--displays"), k == 6 || k == 7 { NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: nil) }; if args.contains("--displays"), k == 14 { model.testLoss() }      // (a test: displays change, then the capture ends)
                if args.contains("--pausing"), k % 8 == 0 { model.toggle() }      // (a test of pause: off, on, off, ...)
                print("\(k) \(model.state.rawValue) | \(model.ms) | \(model.words) | \(model.action) | \(model.problem) | \(model.seen)"); if Double(k) * 0.5 > num("seconds", 12) { exit(0) } } }
        }
        app.run()
    }
}
