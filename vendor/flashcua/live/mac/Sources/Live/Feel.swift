import AVFoundation
import AppKit
import SwiftUI

/// How the Mac feels with the parts of this app switched on one at a time: how long an event takes through the system (F19, which nothing uses), how late a timer wakes up, how evenly the screen refreshes.
/// Nothing leaves the Mac.
@MainActor enum Feel {
    final class Probe { var sent = 0.0, trips: [Double] = [], late: [Double] = [], frames: [Double] = [], last = 0.0 }
    static func run() {
        _ = NSApplication.shared; let p = Probe(); let me = Unmanaged.passUnretained(p).toOpaque()
        let tap = CGEvent.tapCreate(tap: .cgAnnotatedSessionEventTap, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: 1 << CGEventType.keyDown.rawValue, callback: { _, _, e, me in if e.getIntegerValueField(.keyboardEventKeycode) == 80 { let p = Unmanaged<Probe>.fromOpaque(me!).takeUnretainedValue(); p.trips.append(Clock.ms() - p.sent) }; return Unmanaged.passUnretained(e) }, userInfo: me)
        guard let tap else { print("no event tap"); return }; CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
        let w = NSWindow(contentRect: .init(x: 60, y: 60, width: 40, height: 40), styleMask: [.borderless], backing: .buffered, defer: false); w.level = .init(Int(CGWindowLevelForKey(.normalWindow)) - 1); w.orderFrontRegardless()
        final class Tick: NSObject { let p: Probe; init(_ p: Probe) { self.p = p }; @objc func go(_ l: CADisplayLink) { let n = Clock.ms(); if p.last > 0 { p.frames.append(n - p.last) }; p.last = n } }
        let tick = Tick(p), link = NSScreen.screens[0].displayLink(target: tick, selector: #selector(Tick.go(_:))); link.add(to: .main, forMode: .common)
        func sh(_ c: String) -> String { let p = Process(), o = Pipe(); p.executableURL = URL(fileURLWithPath: "/bin/sh"); p.arguments = ["-c", c]; p.standardOutput = o; try? p.run(); let d = o.fileHandleForReading.readDataToEndOfFile(); return String(decoding: d, as: UTF8.self) }
        func used(_ who: String) -> Double { sh("ps -axo time=,comm= | grep -E '\(who)' | grep -v grep").split(separator: "\n").reduce(0) { s, l in let t = l.split(separator: " ")[0].split(separator: ":").compactMap { Double($0) }; return s + t.reduce(0) { $0 * 60 + $1 } } }
        func gpu() -> Double { sh("ioreg -r -d 1 -c IOAccelerator | grep -o '\"Device Utilization %\"=[0-9]*' | head -1 | cut -d= -f2").split(separator: "\n").first.flatMap { Double($0) } ?? .nan }
        func measure(_ name: String, _ seconds: Double) {
            let w0 = used("WindowServer$"), c0 = Clock.ms(); var me0 = rusage(); getrusage(RUSAGE_SELF, &me0); var g: [Double] = []; let sample = DispatchSource.makeTimerSource(queue: .global()); let gl = NSLock(); sample.schedule(deadline: .now() + 0.3, repeating: 0.7); sample.setEventHandler { let v = gpu(); gl.lock(); g.append(v); gl.unlock() }; sample.resume()
            p.trips = []; p.late = []; p.frames = []; p.last = 0; let end = Clock.ms() + seconds * 1e3
            while Clock.ms() < end { let due = Clock.ms() + 20; p.sent = Clock.ms(); CGEvent(keyboardEventSource: nil, virtualKey: 80, keyDown: true)?.post(tap: .cghidEventTap); CGEvent(keyboardEventSource: nil, virtualKey: 80, keyDown: false)?.post(tap: .cghidEventTap); RunLoop.main.run(until: Date().addingTimeInterval(0.02)); p.late.append(max(0, Clock.ms() - due)) }
            sample.cancel(); let took = (Clock.ms() - c0) / 1e3, ws = 100 * (used("WindowServer$") - w0) / took; var me1 = rusage(); getrusage(RUSAGE_SELF, &me1); func sec(_ t: timeval) -> Double { Double(t.tv_sec) + Double(t.tv_usec) / 1e6 }; let mine = 100 * (sec(me1.ru_utime) + sec(me1.ru_stime) - sec(me0.ru_utime) - sec(me0.ru_stime)) / took; gl.lock(); let gm = g.sorted(); gl.unlock()
            func q(_ v: [Double], _ x: Double) -> Double { let s = v.sorted(); return s.isEmpty ? .nan : s[Int(Double(s.count - 1) * x)] }
            let m = q(p.frames, 0.5), slow = p.frames.filter { $0 > 1.7 * m }.count
            print(name.padding(toLength: 34, withPad: " ", startingAt: 0) + String(format: "event %5.1f ms, 1 in 100 over %6.1f | refresh %4.1f ms | window server %4.0f %% cpu | this app %3.0f %% | gpu %3.0f %%", q(p.trips, 0.5), q(p.trips, 0.99), q(p.frames, 0.5), ws, mine, q(gm, 0.5)))
        }
        func wait(_ f: @escaping @Sendable () async -> Void) { var done = false; Task.detached { await f(); await MainActor.run { done = true } }; while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) } }
        let s = num("seconds", 5)
        for round in 1...Int(num("rounds", 2)) {
            print("round \(round)"); measure("nothing on", s)
            for fps in [60, 15] { let e = Eyes(); e.fps = fps; wait { try? await e.start(window: nil) }; let t = DispatchSource.makeTimerSource(queue: .global(qos: .userInteractive)); t.schedule(deadline: .now(), repeating: .milliseconds(100)); t.setEventHandler { _ = e.look() }; t.resume(); measure("screen capture, \(fps) a second", s); t.cancel(); e.stop(); RunLoop.main.run(until: Date().addingTimeInterval(0.4)) }
            do { let m = Model(), v = NSHostingView(rootView: Pill(m: m)); v.sizingOptions = [.preferredContentSize]; let p = KeyPanel(contentRect: .init(x: 0, y: 0, width: 420, height: 120), styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false); p.contentView = v; p.isOpaque = false; p.backgroundColor = .clear; p.level = .statusBar; p.ignoresMouseEvents = true
                let s0 = NSScreen.screens[0].visibleFrame; p.setFrameTopLeftPoint(.init(x: s0.maxX - 440, y: s0.maxY - 12)); p.orderFrontRegardless(); m.words = "a test of the panel"; measure("panel, still", s); var k = 0; let t = Timer(timeInterval: 0.05, repeats: true) { _ in MainActor.assumeIsolated { k += 1; m.action = "a test of the panel \(k)"; m.ms = "\(k) ms" } }; RunLoop.main.add(t, forMode: .common); measure("panel, text changing 20 a second", s); t.invalidate(); p.orderOut(nil) }
            let ears = Ears(); ears.local = false; ears.onPcm = { _, _ in }; wait { try? await ears.start() }; measure("microphone", s); ears.stop(); RunLoop.main.run(until: Date().addingTimeInterval(0.4)); measure("nothing on", s)
        }
    }
}
