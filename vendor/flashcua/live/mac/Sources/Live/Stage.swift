import AppKit

/// A window to test on: a form and buttons, drawn here, so that clicks and keys posted to this process alone are enough. It says on stdout what happened when.
final class StageWindow: NSWindow { override var canBecomeKey: Bool { true } }
final class Stage: NSView {
    struct Box { let name: String, r: CGRect, field: Bool }
    let boxes: [Box]; var text: [String: String] = [:], focus: String?, status = "Nothing saved yet", pressed = "", count = 0
    override var isFlipped: Bool { true }
    override init(frame: NSRect) {
        var b: [Box] = []; for (i, n) in ["Name", "City", "Email"].enumerated() { b.append(Box(name: n, r: CGRect(x: 330, y: 120 + i * 70, width: 420, height: 40), field: true)) }
        for (i, n) in ["Orders", "Customers", "Reports", "Settings"].enumerated() { b.append(Box(name: n, r: CGRect(x: 30, y: 110 + i * 60, width: 180, height: 44), field: false)) }
        b.append(Box(name: "Save", r: CGRect(x: 330, y: 340, width: 130, height: 44), field: false)); b.append(Box(name: "Clear", r: CGRect(x: 480, y: 340, width: 130, height: 44), field: false)); boxes = b; super.init(frame: frame)
    }
    required init?(coder: NSCoder) { nil }
    func say(_ o: [String: Any]) { var o = o; o["at"] = Clock.ms(); if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) { print(s); fflush(stdout) } }
    var marked = false
    func handle(_ e: NSEvent) -> Bool {
        guard let c = e.cgEvent, c.getIntegerValueField(.eventSourceUserData) == Hands.mark, let w = window else { return false }
        if e.type == .leftMouseDown, let a = aim { let top = NSScreen.screens[0].frame.height, p = CGPoint(x: c.location.x - w.frame.minX, y: c.location.y - (top - w.frame.maxY)); let hit = hypot(p.x - a.x, p.y - a.y) < 40; say(["hit": hit, "ms": Int(Clock.ms() - shownAt), "target": [Int(a.x / 960 * 999), Int(a.y / 544 * 999)], "click": [Int(p.x / 960 * 999), Int(p.y / 544 * 999)]]); if hit { next() }; return true }
        if e.type == .leftMouseDown { let top = NSScreen.screens[0].frame.height, p = CGPoint(x: c.location.x - w.frame.minX, y: c.location.y - (top - w.frame.maxY)); let b = boxes.first { $0.r.contains(p) }
            marked = b?.field == true && c.getIntegerValueField(.mouseEventClickState) >= 2                        // a double or triple click marks the text, as anywhere
            say(["click": b?.name ?? "nothing", "x": p.x, "y": p.y]); focus = b?.field == true ? b!.name : (b == nil ? nil : focus)
            if let b, !b.field { pressed = b.name; count += 1; if b.name == "Save" { status = "Saved: " + ["Name", "City", "Email"].compactMap { text[$0].map { v in "\(v)" } }.joined(separator: ", "); text = [:]; focus = nil } else if b.name == "Clear" { text = [:]; status = "Cleared" } else { status = "\(b.name) opened" } }
        } else if e.type == .keyDown { let s = e.characters ?? ""; say(["key": s, "code": e.keyCode, "focus": focus ?? ""])
            if let f = focus { let all = marked; marked = false; if all, e.keyCode == 51 || e.keyCode == 117 { text[f] = "" } else if e.keyCode == 117 {} else if e.keyCode == 51 { text[f] = String((text[f] ?? "").dropLast()) } else if e.keyCode == 48 { let k = ["Name", "City", "Email"]; focus = k[(k.firstIndex(of: f)! + 1) % 3] } else if e.modifierFlags.contains(.command) { if s == "a" { marked = true } } else if e.keyCode != 36 { text[f] = (all ? "" : text[f] ?? "") + s } }
        }
        needsDisplay = true; return true
    }
    override func draw(_ r: NSRect) {
        if let aim { NSColor(red: 0.17, green: 0.53, blue: 0.82, alpha: 1).setFill(); bounds.fill(); for (r, c) in [(40.0, NSColor.white), (30, NSColor(red: 0.58, green: 0.76, blue: 0.89, alpha: 1)), (18, .white), (8, NSColor(red: 0.58, green: 0.76, blue: 0.89, alpha: 1))] { c.setFill(); NSBezierPath(ovalIn: CGRect(x: aim.x - r, y: aim.y - r, width: 2 * r, height: 2 * r)).fill() }; ("Targets hit: \(max(0, hits - 1))" as NSString).draw(at: CGPoint(x: 400, y: 30), withAttributes: [.font: NSFont.systemFont(ofSize: 22), .foregroundColor: NSColor.white]); return }
        if let slide { slide.draw(in: bounds, from: .zero, operation: .copy, fraction: 1, respectFlipped: true, hints: [.interpolation: NSImageInterpolation.high.rawValue]); return }
        NSColor(white: 0.97, alpha: 1).setFill(); bounds.fill(); func t(_ s: String, _ x: CGFloat, _ y: CGFloat, _ z: CGFloat, _ c: NSColor = .black) { (s as NSString).draw(at: CGPoint(x: x, y: y), withAttributes: [.font: NSFont.systemFont(ofSize: z), .foregroundColor: c]) }
        t("Customer form", 330, 50, 26)
        for b in boxes { let p = NSBezierPath(roundedRect: b.r, xRadius: 6, yRadius: 6); (b.field ? NSColor.white : b.name == pressed ? NSColor(red: 0.1, green: 0.35, blue: 0.75, alpha: 1) : NSColor(red: 0.2, green: 0.5, blue: 0.95, alpha: 1)).setFill(); p.fill(); (focus == b.name ? NSColor.systemBlue : NSColor.gray).setStroke(); p.lineWidth = focus == b.name ? 3 : 1; p.stroke()
            if b.field { t(b.name, 250, b.r.minY + 9, 18); if marked, focus == b.name, let x = text[b.name], !x.isEmpty { NSColor(red: 0.7, green: 0.84, blue: 1, alpha: 1).setFill(); CGRect(x: b.r.minX + 10, y: b.r.minY + 7, width: (x as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 18)]).width, height: 26).fill() }; t((text[b.name] ?? "") + (focus == b.name ? "|" : ""), b.r.minX + 10, b.r.minY + 9, 18) } else { t(b.name, b.r.minX + 16, b.r.minY + 10, 18, .white) } }
        t(status, 330, 420, 20, .darkGray)
    }
    var slide: NSImage?, aim: CGPoint?, hits = 0, shownAt = 0.0, times: [Double] = []            // aim: a target to hit, again and again at another place
    func next() { hits += 1; if hits > 1 { times.append(Clock.ms() - shownAt) }; shownAt = Clock.ms(); aim = CGPoint(x: .random(in: 150...810), y: .random(in: 130...470)); needsDisplay = true }
    static func run(seconds: Double, front: Bool, slides: String? = nil, every: Double = 0.5) {
        let busy = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "test"); _ = busy      // (no napping behind other windows)
        let app = NSApplication.shared; app.setActivationPolicy(.accessory)
        let s = NSScreen.screens[0].frame, w = StageWindow(contentRect: CGRect(x: s.minX + 80, y: s.minY + 60, width: 960, height: 544), styleMask: [.borderless], backing: .buffered, defer: false); let v = Stage(frame: CGRect(x: 0, y: 0, width: 960, height: 544)); w.contentView = v; w.level = .init(rawValue: Int(CGWindowLevelForKey(.normalWindow)) - 1); w.orderBack(nil)   // behind everything: out of the user's way
        if args.contains("--visible") { w.level = .floating; w.orderFrontRegardless() }                          // seen (macOS does not redraw a covered window), without taking the keyboard from anybody
        if front { w.level = .screenSaver; app.activate(ignoringOtherApps: true); w.makeKeyAndOrderFront(nil) }
        NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .keyDown, .keyUp, .mouseMoved, .scrollWheel, .rightMouseDown]) { v.handle($0) ? nil : $0 }
        if args.contains("--aim") { v.next() }
        if let slides { let fs = (try? FileManager.default.contentsOfDirectory(atPath: slides).filter { $0.hasSuffix(".png") }.sorted { $0.localizedStandardCompare($1) == .orderedAscending }) ?? []; let im = fs.compactMap { NSImage(contentsOfFile: slides + "/" + $0) }; var k = 0; v.slide = im.first
            Timer.scheduledTimer(withTimeInterval: every, repeats: true) { _ in k += 1; v.slide = im[(k * 7) % im.count]; v.needsDisplay = true } }
        v.say(["pid": getpid()]); DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { let t = v.times.sorted(); v.say(["end": v.status, "text": v.text, "targets": t.count, "median ms": t.isEmpty ? 0 : Int(t[t.count / 2])]); exit(0) }; app.run()
    }
}
