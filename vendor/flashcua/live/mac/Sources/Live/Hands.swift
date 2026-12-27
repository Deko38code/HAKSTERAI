import AppKit
import Carbon.HIToolbox

/// Carries out RIL steps, in order, on its own queue.
final class Hands {
    let area: () -> CGRect                    // what the picture shows, in global points
    var units = (999.0, 999.0)                // the largest X and Y; the server says which
    let pid: pid_t?                           // only to this process, without moving the real pointer (tests); nil: the whole machine
    let dry: Bool
    static let mark: Int64 = 0x4C495645       // on every event of ours, so that the stop key only reacts to the user's
    private let q = DispatchQueue(label: "hands", qos: .userInteractive), src = CGEventSource(stateID: .hidSystemState)
    private var at = CGPoint.zero, epoch = 0
    /// What keydown! and mousedown! hold down until keyup! and mouseup! (only touched on q). Dropping lets go of all of it.
    private var heldKeys: [(String, CGKeyCode)] = [], heldFlags: CGEventFlags = [], mouseHeld = false, repeating: DispatchSourceTimer?
    private let lock = NSLock()
    /// The overlay: each step before it is carried out (on the main thread), with its places in global points and its text.
    var show: ((String, [CGPoint], String) -> Void)?
    /// keepPointer: after a click or a scroll the real pointer goes back to where the user left it; the agent's own is drawn by the overlay.
    /// lead: ms the hands wait for the drawn cursor to get there first.
    var keepPointer = false, lead = 0.0
    var pointer: CGPoint { at }
    private var userAt: CGPoint?, steps = 0
    private static let pointing: Set<String> = ["click", "right", "middle", "double", "triple", "move", "mousedown", "drag", "scroll"], restoring: Set<String> = ["click", "right", "middle", "double", "triple", "drag", "scroll"]
    init(area: @escaping () -> CGRect, pid: pid_t? = nil, dry: Bool = false) { self.area = area; self.pid = pid; self.dry = dry; at = CGEvent(source: nil)?.location ?? .zero; src?.localEventsSuppressionInterval = 0 }

    /// Drops everything that has not been carried out yet.
    func drop() { lock.lock(); epoch += 1; lock.unlock(); q.async { self.letGo() } }
    func run(_ s: Step, done: @escaping (Double) -> Void) {
        lock.lock(); let e = epoch; lock.unlock()
        q.async { self.lock.lock(); let ok = e == self.epoch; self.lock.unlock(); if ok { if self.dry { self.preview(s) } else { self.perform(s) }; done(Clock.ms()) } }
    }
    private func post(_ e: CGEvent?) { guard let e else { return }; e.setIntegerValueField(.eventSourceUserData, value: Hands.mark); if let pid { e.postToPid(pid) } else { e.post(tap: .cghidEventTap) } }
    private func gap(_ ms: Double) { usleep(UInt32(ms * 1000)) }
    private func point(_ a: [String], _ i: Int) -> CGPoint? {
        guard a.count >= i + 2, let x = Double(a[i]), let y = Double(a[i + 1]) else { return nil }; let r = area()
        return CGPoint(x: r.minX + min(max(x, 0), units.0) / units.0 * (r.width - 1), y: r.minY + min(max(y, 0), units.1) / units.1 * (r.height - 1))
    }
    private func mouse(_ t: CGEventType, _ b: CGMouseButton = .left, _ n: Int64 = 1, _ f: CGEventFlags = []) { let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: at, mouseButton: b); e?.setIntegerValueField(.mouseEventClickState, value: n); e?.flags = f; post(e) }
    private func click(_ p: CGPoint?, _ b: CGMouseButton, _ n: Int, _ f: CGEventFlags) {
        let (d, u): (CGEventType, CGEventType) = b == .left ? (.leftMouseDown, .leftMouseUp) : b == .right ? (.rightMouseDown, .rightMouseUp) : (.otherMouseDown, .otherMouseUp)
        if let p { at = p; mouse(.mouseMoved, .left, 0, f); gap(1) }
        for k in 1...n { mouse(d, b, Int64(k), f); gap(4); mouse(u, b, Int64(k), f); if k < n { gap(20) } }
    }
    /// What is wrong with a step, in words for the model; nil if it can be carried out. A step with an error is not carried out at all.
    static func problem(_ s: Step) -> String? {
        if case .bad(let t) = s { return "\(t) is not a RIL event" }
        guard case .event(let n, let a, let held) = s else { return nil }
        func numbers(_ k: ClosedRange<Int>, _ what: String) -> String? { k.contains(a.count) && a.allSatisfy { Double($0).map { $0.isFinite && abs($0) < 1e5 } ?? false } ? nil : "\(n)!\(a.joined(separator: ",")) is not valid" + (a.first { Double($0).map { !$0.isFinite || abs($0) >= 1e5 } ?? true }.map { ": \"\($0)\" is not a number" } ?? "") + ", \(n) takes \(what)" }
        if let h = held.first(where: { modifiers[$0.lowercased()] == nil }) { return "\(h) is not a key that can be held" }
        switch n {
        case "click", "right": return a.isEmpty ? nil : numbers(2...2, "X,Y")
        case "middle", "double", "triple", "move": return numbers(2...2, "X,Y")
        case "drag": return numbers(4...4, "X1,Y1,X2,Y2")
        case "scroll": return a.count == 1 || a.count == 3 ? numbers(1...3, "N or N,X,Y") : "scroll takes N or N,X,Y"
        case "key": return a.isEmpty ? "key needs the name of a key" : a.first { modifiers[$0.lowercased()] == nil && codes[$0.lowercased()] == nil && character($0) == nil }.map { "there is no key \($0)" }
        case "keydown": return a.isEmpty ? "keydown needs the name of a key" : a.first { modifiers[$0.lowercased()] == nil && codes[$0.lowercased()] == nil && character($0) == nil }.map { "there is no key \($0)" }
        case "keyup": return a.first { modifiers[$0.lowercased()] == nil && codes[$0.lowercased()] == nil && character($0) == nil }.map { "there is no key \($0)" }
        case "mousedown", "mouseup": return a.isEmpty ? nil : numbers(2...2, "X,Y")
        case "point": return numbers(2...2, "X,Y")
        case "note": return a.count == 3 && Double(a[0]) != nil && Double(a[1]) != nil ? nil : "note takes X,Y,\"text\""
        case "mark", "arrow": return numbers(4...4, "X1,Y1,X2,Y2")
        case "type", "answer", "pause", "noop", "done", "fail", "clear": return nil
        default: return "there is no event \(n)"
        }
    }
    func perform(_ s: Step) {
        steps += 1
        guard case .event(let name, let a, let held) = s else { if case .text(let t) = s { tell("type", [], t); type(t) }; return }
        let p = places(name, a); tell(name, p, label(name, a, held))
        if lead > 0, !p.isEmpty, Hands.pointing.contains(name) { gap(lead) }
        let user = keepPointer && Hands.restoring.contains(name) ? userPointer() : nil
        let f = flags(held).union(heldFlags)
        if !held.isEmpty, name != "key" { hold(f) { act(name, a, f) } } else { act(name, a, f) }
        if let user { giveBack(user) }
    }
    /// Dry hands: only what the overlay shows of a step.
    private func preview(_ s: Step) {
        guard case .event(let name, let a, let held) = s else { if case .text(let t) = s { tell("type", [], t) }; return }
        let p = places(name, a); tell(name, p, label(name, a, held)); if Hands.pointing.contains(name), let l = p.last { at = l }
    }
    private func label(_ n: String, _ a: [String], _ held: [String]) -> String { n == "note" ? (a.count > 2 ? a[2] : "") : n == "key" || n == "keydown" ? (held + a).joined(separator: "+") : a.first ?? "" }
    private func tell(_ n: String, _ p: [CGPoint], _ t: String) { if let show { DispatchQueue.main.async { show(n, p, t) } } }
    private func places(_ n: String, _ a: [String]) -> [CGPoint] {
        switch n {
        case "click", "right", "middle", "double", "triple", "move", "mousedown", "mouseup", "point", "note": return [point(a, 0) ?? at]
        case "drag", "mark", "arrow": return [point(a, 0), point(a, 2)].compactMap { $0 }
        case "scroll": return [a.count == 3 ? point(a, 1) ?? at : at]
        default: return []
        }
    }
    /// Where the user's pointer is: where it was before our first step, unless the user has moved it since (then it is not where we left it).
    private func userPointer() -> CGPoint? {
        guard !mouseHeld, let now = CGEvent(source: nil)?.location else { return nil }
        if userAt == nil || hypot(now.x - at.x, now.y - at.y) > 2 { userAt = now }
        return userAt
    }
    /// The real pointer back to the user, a moment after the click (the program reads where it is), unless more steps came or the user took it.
    private func giveBack(_ u: CGPoint) {
        let k = steps
        q.asyncAfter(deadline: .now() + .milliseconds(60)) { [self] in
            guard k == steps, !mouseHeld, let now = CGEvent(source: nil)?.location, hypot(now.x - at.x, now.y - at.y) <= 2 else { return }
            CGWarpMouseCursorPosition(u); CGAssociateMouseAndMouseCursorPosition(1)
        }
    }
    private func act(_ name: String, _ a: [String], _ f: CGEventFlags) {
        switch name {
        case "click": click(point(a, 0), .left, 1, f)
        case "right": click(point(a, 0), .right, 1, f)
        case "middle": click(point(a, 0), .center, 1, f)
        case "double": click(point(a, 0), .left, 2, f)
        case "triple": click(point(a, 0), .left, 3, f)
        case "move": if let p = point(a, 0) { if mouseHeld { glide(p, f) } else { at = p; mouse(.mouseMoved, .left, 0, f) } }
        case "mousedown": if let p = point(a, 0) { at = p; mouse(.mouseMoved, .left, 0, f); gap(1) }; mouse(.leftMouseDown, .left, 1, f); mouseHeld = true
        case "mouseup": if let p = point(a, 0) { glide(p, f) }; mouse(.leftMouseUp, .left, 1, f); mouseHeld = false
        case "keydown": keyDown(a)
        case "keyup": keyUp(a)
        case "done", "fail": letGo()
        case "drag":
            guard let p = point(a, 0), let to = point(a, 2) else { return }
            at = p; mouse(.mouseMoved, .left, 0, f); gap(2); mouse(.leftMouseDown, .left, 1, f); gap(10)
            for k in 1...10 { at = CGPoint(x: p.x + (to.x - p.x) * Double(k) / 10, y: p.y + (to.y - p.y) * Double(k) / 10); mouse(.leftMouseDragged, .left, 1, f); gap(4) }
            gap(10); mouse(.leftMouseUp, .left, 1, f)
        case "scroll":
            guard let n = a.first.flatMap(Double.init) else { return }
            if let p = point(a, 1) { at = p; mouse(.mouseMoved, .left, 0, f); gap(1) }
            let e = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 1, wheel1: Int32(min(max(n * 3, -300), 300)), wheel2: 0, wheel3: 0); e?.location = at; e?.flags = f; post(e)
        case "key": press(a)
        default: break                        // noop, pause, answer: nothing for the hands
        }
    }
    private func type(_ t: String) {
        for line in t.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if line.offset > 0 { tap(CGKeyCode(kVK_Return), []) }
            var u = Array(line.element.utf16)[...]
            while !u.isEmpty { var n = min(20, u.count); if n < u.count, UTF16.isLeadSurrogate(u[u.startIndex + n - 1]) { n -= 1 }; let c = Array(u.prefix(n)); u = u.dropFirst(n)
                for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down); e?.flags = []; if down { e?.keyboardSetUnicodeString(stringLength: c.count, unicodeString: c) }; post(e) }; gap(1) }
        }
    }
    /// While the button is held: the pointer goes there in steps, as a drag.
    private func glide(_ p: CGPoint, _ f: CGEventFlags) { let s = at; for k in 1...10 { at = CGPoint(x: s.x + (p.x - s.x) * Double(k) / 10, y: s.y + (p.y - s.y) * Double(k) / 10); mouse(.leftMouseDragged, .left, 1, f); gap(4) } }
    private func keyCode(_ x: String) -> CGKeyCode? { Hands.codes[x.lowercased()] ?? Hands.character(x)?.0 }
    private func modifierDown(_ m: CGEventFlags, _ down: Bool) {
        guard let k = Hands.modifierKeys.first(where: { $0.0 == m })?.1 else { return }; if down { heldFlags.insert(m) } else { heldFlags.remove(m) }
        let e = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: down); e?.type = .flagsChanged; e?.flags = heldFlags; post(e)
    }
    private func keyDown(_ a: [String]) {
        for x in a {
            if let m = Hands.modifiers[x.lowercased()] { if !heldFlags.contains(m) { modifierDown(m, true) }; continue }
            guard let c = keyCode(x), !heldKeys.contains(where: { $0.1 == c }) else { continue }
            let e = CGEvent(keyboardEventSource: src, virtualKey: c, keyDown: true); e?.flags = heldFlags; post(e); heldKeys.append((x.lowercased(), c))
        }
        autorepeat()
    }
    private func keyUp(_ a: [String]) {
        let all = a.isEmpty, codes = a.compactMap { Hands.modifiers[$0.lowercased()] == nil ? keyCode($0) : nil }, mods = a.compactMap { Hands.modifiers[$0.lowercased()] }
        for (_, c) in heldKeys.reversed() where all || codes.contains(c) { let e = CGEvent(keyboardEventSource: src, virtualKey: c, keyDown: false); e?.flags = heldFlags; post(e) }
        heldKeys.removeAll { all || codes.contains($0.1) }
        for (m, _) in Hands.modifierKeys.reversed() where heldFlags.contains(m) && (all || mods.contains(m)) { modifierDown(m, false) }
        autorepeat()
    }
    /// As a real keyboard: the key pressed last repeats while it is held, after a short delay.
    private func autorepeat() {
        repeating?.cancel(); repeating = nil; guard let c = heldKeys.last?.1 else { return }
        let t = DispatchSource.makeTimerSource(queue: q); t.schedule(deadline: .now() + .milliseconds(300), repeating: .milliseconds(33))
        t.setEventHandler { [weak self] in guard let self else { return }; let e = CGEvent(keyboardEventSource: self.src, virtualKey: c, keyDown: true); e?.flags = self.heldFlags; e?.setIntegerValueField(.keyboardEventAutorepeat, value: 1); self.post(e) }
        t.resume(); repeating = t
    }
    /// Lets go of every key and button still held (on q).
    private func letGo() { keyUp([]); if mouseHeld { mouse(.leftMouseUp, .left, 1, heldFlags); mouseHeld = false } }
    private func tap(_ k: CGKeyCode, _ f: CGEventFlags) { hold(f) { for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: down); e?.flags = f; post(e); if down { gap(4) } } } }
    private static let modifierKeys: [(CGEventFlags, CGKeyCode)] = [(.maskControl, 59), (.maskAlternate, 58), (.maskShift, 56), (.maskCommand, 55), (.maskSecondaryFn, 63)]
    /// Modifiers go down before and up after, as keys of their own. With flags on the other key alone macOS goes on believing that they are held, for everything the user does next.
    private func hold(_ f: CGEventFlags, _ body: () -> Void) {
        let m = Hands.modifierKeys.filter { f.contains($0.0) && !heldFlags.contains($0.0) }; var now = heldFlags
        for (g, k) in m { now.insert(g); let e = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: true); e?.type = .flagsChanged; e?.flags = now; post(e) }
        if !m.isEmpty { gap(1) }; body()
        for (g, k) in m.reversed() { now.remove(g); let e = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: false); e?.type = .flagsChanged; e?.flags = now; post(e) }
    }
    private func flags(_ k: [String]) -> CGEventFlags { var f: CGEventFlags = []; for x in k { if let m = Hands.modifiers[x.lowercased()] { f.insert(m) } }; return f }
    private func press(_ k: [String]) {
        let f = flags(k).union(heldFlags); let plain = k.filter { Hands.modifiers[$0.lowercased()] == nil }
        for x in plain { if let c = Hands.codes[x.lowercased()] { tap(c, f) } else if let (c, shift) = Hands.character(x) { tap(c, shift ? f.union(.maskShift) : f) } else { type(x) } }
    }
    static let modifiers: [String: CGEventFlags] = ["ctrl": .maskControl, "control": .maskControl, "control_l": .maskControl, "shift": .maskShift, "shift_l": .maskShift, "alt": .maskAlternate, "alt_l": .maskAlternate, "option": .maskAlternate, "cmd": .maskCommand, "command": .maskCommand, "super": .maskCommand, "super_l": .maskCommand, "win": .maskCommand, "meta": .maskCommand, "fn": .maskSecondaryFn]
    static let codes: [String: CGKeyCode] = ["return": 36, "enter": 36, "kp_enter": 76, "tab": 48, "space": 49, "backspace": 51, "delete": 117, "forwarddelete": 117, "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "page_up": 116, "pageup": 116, "page_down": 121, "pagedown": 121, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111, "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79, "f19": 80]
    /// The usual names of the keys with a sign on them.
    static let names: [String: String] = ["minus": "-", "hyphen": "-", "plus": "+", "equal": "=", "equals": "=", "underscore": "_", "period": ".", "dot": ".", "comma": ",", "slash": "/", "backslash": "\\", "semicolon": ";", "colon": ":", "apostrophe": "'", "quote": "'", "quotedbl": "\"", "grave": "`", "backtick": "`", "asciitilde": "~", "tilde": "~", "bracketleft": "[", "bracketright": "]", "braceleft": "{", "braceright": "}", "parenleft": "(", "parenright": ")", "asterisk": "*", "ampersand": "&", "percent": "%", "dollar": "$", "numbersign": "#", "at": "@", "exclam": "!", "question": "?", "less": "<", "greater": ">", "bar": "|", "pipe": "|", "asciicircum": "^"]
    /// The key that writes a character on the current keyboard layout.
    static func character(_ key: String) -> (CGKeyCode, Bool)? { let s = names[key.lowercased()] ?? key; layoutLock.lock(); defer { layoutLock.unlock() }; return s.count == 1 ? layout[s] ?? layout[s.lowercased()].map { ($0.0, true) } : nil }
    nonisolated(unsafe) private static var layout: [String: (CGKeyCode, Bool)] = [:]
    private static let layoutLock = NSLock()
    /// macOS lets only the main thread ask for the keyboard layout (it ends the app otherwise): read once at the start, and again whenever the user changes it.
    @MainActor static func readLayout(watch: Bool = true) {
        var t: [String: (CGKeyCode, Bool)] = [:]
        if let src = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(), let p = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData) {
            let d = Unmanaged<CFData>.fromOpaque(p).takeUnretainedValue() as Data, kind = UInt32(LMGetKbdType())
            d.withUnsafeBytes { b in let l = b.bindMemory(to: UCKeyboardLayout.self).baseAddress!
                for shift in [false, true] { for k in 0..<UInt16(51) { var dead: UInt32 = 0, n = 0, c = [UniChar](repeating: 0, count: 4)
                    if UCKeyTranslate(l, k, UInt16(kUCKeyActionDown), shift ? 2 : 0, kind, OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, 4, &n, &c) == noErr, n == 1 { let s = String(utf16CodeUnits: c, count: 1); if t[s] == nil { t[s] = (k, shift) } } } } }
        }
        layoutLock.lock(); layout = t; layoutLock.unlock()
        if watch { DistributedNotificationCenter.default().addObserver(forName: .init(kTISNotifySelectedKeyboardInputSourceChanged as String), object: nil, queue: .main) { _ in MainActor.assumeIsolated { readLayout(watch: false) } } }
    }
}

enum Clock {
    private static let base: Double = { var t = mach_timebase_info(); mach_timebase_info(&t); return Double(t.numer) / Double(t.denom) / 1e6 }()
    static func ms() -> Double { Double(mach_absolute_time()) * base }
    static func ms(_ t: UInt64) -> Double { Double(t) * base }
}
