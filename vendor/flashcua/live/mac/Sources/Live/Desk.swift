import AppKit

/// A small pretend desktop to test on, as slow as a real one: Spotlight takes a moment, apps take about a second, and whatever is typed at the wrong time lands in the window in front.
final class Desk: NSView {
    struct App { let name: String, color: NSColor }
    let apps = [App(name: "Finder", color: .systemBlue), App(name: "Chrome", color: .systemRed), App(name: "Notes", color: .systemYellow), App(name: "Mail", color: .systemTeal), App(name: "Settings", color: .systemGray)]
    var open: [String] = [], bouncing: Set<String> = [], search: String?, shown: CGFloat = 0, url = "", page = "New Tab", note = "", stray = "", editing = false, log: [String] = [], toggles = 0, opened = 0, loading = false
    var dock = true
    override var isFlipped: Bool { true }
    var front: String { open.last ?? "Editor" }
    func say(_ o: [String: Any]) { var o = o; o["at"] = Clock.ms(); if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) { print(s); fflush(stdout) } }
    func later(_ ms: Int, _ f: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms)) { f(); self.needsDisplay = true } }
    func icon(_ i: Int) -> CGRect { CGRect(x: 280 + i * 84, y: 466, width: 56, height: 56) }
    let bar = CGRect(x: 250, y: 92, width: 560, height: 30), win = CGRect(x: 150, y: 50, width: 700, height: 390)
    func launch(_ n: String) { guard apps.contains(where: { $0.name == n }) else { return }; opened += 1; if open.contains(n) { open.removeAll { $0 == n }; open.append(n); editing = true; return }; guard !bouncing.contains(n) else { return }; bouncing.insert(n); later(900) { self.bouncing.remove(n); self.open.append(n); self.editing = true } }
    var hit: String? { guard let s = search?.lowercased().trimmingCharacters(in: .whitespaces), !s.isEmpty else { return nil }; return apps.first { $0.name.lowercased().hasPrefix(s) || ("google " + $0.name.lowercased()).hasPrefix(s) || s.hasSuffix($0.name.lowercased()) }?.name }

    func handle(_ e: NSEvent) -> Bool {
        guard let c = e.cgEvent, c.getIntegerValueField(.eventSourceUserData) == Hands.mark, let w = window else { return false }
        if e.type == .leftMouseDown {
            let top = NSScreen.screens[0].frame.height, p = CGPoint(x: c.location.x - w.frame.minX, y: c.location.y - (top - w.frame.maxY)); var what = "nothing"
            if dock, let i = apps.indices.first(where: { icon($0).insetBy(dx: -8, dy: -8).contains(p) }) { what = "Dock " + apps[i].name; launch(apps[i].name); search = nil }
            else if search != nil, shown > 0 { if CGRect(x: 250, y: 190, width: 460, height: 44).contains(p), let h = hit { what = "result " + h; search = nil; shown = 0; launch(h) } else { what = "beside Spotlight"; search = nil; shown = 0 } }
            else if front == "Chrome", bar.contains(p) { what = "address bar"; editing = true } else if win.contains(p) { what = front + " window" }
            say(["click": what])
        } else if e.type == .keyDown {
            let s = e.characters ?? "", k = e.keyCode; say(["key": k == 36 ? "Return" : s, "cmd": e.modifierFlags.contains(.command), "goes to": search != nil && shown > 0 ? "Spotlight" : front])
            if e.modifierFlags.contains(.command) { if k == 49 { toggles += 1; later(180) { if self.search == nil { self.search = ""; self.shown = 0.5; self.later(60) { self.shown = 1 } } else { self.search = nil; self.shown = 0 } } } else if s == "a" { if front == "Chrome" { url = "" } } else if s == "l" { editing = true; url = "" } }
            else if k == 53 { search = nil; shown = 0 }
            else if search != nil, shown > 0 { if k == 36 { if let h = hit { search = nil; shown = 0; launch(h) } } else if k == 51 { search = String(search!.dropLast()) } else { search! += s } }
            else if front == "Chrome" { if k == 36 { if !url.isEmpty { loading = true; let u = url; later(600) { self.loading = false; self.page = u } } } else if k == 51 { url = String(url.dropLast()) } else { url += s } }
            else if front == "Notes" { if k == 51 { note = String(note.dropLast()) } else { note += k == 36 ? "\n" : s } }
            else if front == "Editor" { stray += k == 36 ? "\n" : s } else { stray += k == 36 ? "\n" : s }
        }
        needsDisplay = true; return true
    }
    override func draw(_ r: NSRect) {
        NSGradient(starting: NSColor(red: 0.16, green: 0.3, blue: 0.55, alpha: 1), ending: NSColor(red: 0.55, green: 0.4, blue: 0.6, alpha: 1))!.draw(in: bounds, angle: 60)
        func t(_ s: String, _ x: CGFloat, _ y: CGFloat, _ z: CGFloat, _ c: NSColor = .black, _ w: CGFloat = 640) { (s as NSString).draw(in: CGRect(x: x, y: y, width: w, height: 340), withAttributes: [.font: NSFont.systemFont(ofSize: z), .foregroundColor: c]) }
        func box(_ q: CGRect, _ c: NSColor, _ rad: CGFloat = 8, _ line: NSColor? = nil) { let p = NSBezierPath(roundedRect: q, xRadius: rad, yRadius: rad); c.setFill(); p.fill(); if let line { line.setStroke(); p.stroke() } }
        NSColor(white: 1, alpha: 0.85).setFill(); CGRect(x: 0, y: 0, width: bounds.width, height: 24).fill(); t("\(front)    File    Edit    View    Window    Help", 14, 4, 13)
        box(win, .white, 10, .lightGray); box(CGRect(x: win.minX, y: win.minY, width: win.width, height: 32), NSColor(white: 0.9, alpha: 1), 10); for (i, c) in [NSColor.systemRed, .systemYellow, .systemGreen].enumerated() { box(CGRect(x: win.minX + 12 + CGFloat(i) * 20, y: win.minY + 10, width: 12, height: 12), c, 6) }
        t(front == "Editor" ? "Untitled - Editor" : front == "Chrome" ? "\(page) - Google Chrome" : front, win.minX + 280, win.minY + 8, 13)
        switch front {
        case "Chrome": box(bar, NSColor(white: 0.95, alpha: 1), 15, editing ? .systemBlue : .lightGray); t(url.isEmpty ? "Search Google or type a URL" : url + "|", bar.minX + 14, bar.minY + 7, 14, url.isEmpty ? .gray : .black); 
            if loading { t("Loading...", 440, 230, 24, .gray) } else if page == "New Tab" { t("Google", 430, 190, 44, .systemBlue); box(CGRect(x: 320, y: 260, width: 360, height: 36), .white, 18, .lightGray); t("Search Google or type a URL", 345, 268, 14, .gray) }
            else if page.lowercased().contains("wikipedia") { t("W", 190, 140, 40); t("WIKIPEDIA", 240, 144, 20); t("The Free Encyclopedia", 240, 168, 11, .darkGray); box(CGRect(x: 480, y: 146, width: 300, height: 26), .white, 3, .gray); t("Search Wikipedia", 490, 151, 12, .gray)
                t("Welcome to Wikipedia,", 200, 206, 24); t("the free encyclopedia that anyone can edit.", 200, 236, 14); t("From today's featured article", 200, 268, 16); t("The history of the city goes back to a settlement on the river that grew into a trading post. It received its charter in the thirteenth century and was rebuilt after a fire ...", 200, 292, 13, .darkGray, 300); t("In the news", 540, 268, 16); t("- A comet becomes visible to the naked eye\n- A new bridge opens after six years\n- The final ends in a draw", 540, 292, 13, .darkGray, 280) }
            else { t(page, 220, 170, 26); t("This site can be reached. Welcome.", 220, 210, 14, .darkGray) }
        case "Notes": t(note + "|", win.minX + 24, win.minY + 50, 18)
        case "Editor": t("Meeting notes\n- budget\n- hiring\n" + stray + "|", win.minX + 24, win.minY + 50, 16)
        default: t(front + " window", win.minX + 40, win.minY + 60, 22, .darkGray)
        }
        if dock { box(CGRect(x: 262, y: 456, width: 440, height: 80), NSColor(white: 1, alpha: 0.45), 18) }
        if dock { for (i, a) in apps.enumerated() { let q = icon(i); box(bouncing.contains(a.name) ? q.offsetBy(dx: 0, dy: -10) : q, a.color, 13); t(String(a.name.prefix(1)), q.minX + 19, q.minY + 10, 28, .white); t(a.name, q.minX + (a.name.count > 6 ? -2 : 6), q.maxY, 11, .black, 80); if open.contains(a.name) { box(CGRect(x: q.midX - 2, y: q.maxY + 14, width: 4, height: 4), .black, 2) } } }
        if let s = search, shown > 0 { let a = shown; box(CGRect(x: 240, y: 130, width: 480, height: s.isEmpty ? 56 : 112), NSColor(white: 0.96, alpha: a), 14, .gray); t(s.isEmpty ? "Spotlight Search" : s + "|", 290, 144, 24, s.isEmpty ? .gray : NSColor(white: 0, alpha: a)); t("⌕", 254, 140, 28, .gray); if !s.isEmpty { box(CGRect(x: 250, y: 190, width: 460, height: 44), hit == nil ? .clear : .systemBlue, 8); t(hit.map { $0 + "  - Application" } ?? "No results", 264, 202, 17, hit == nil ? .gray : .white) } }
    }
    static func run(seconds: Double, dock: Bool) {
        let busy = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "test"); _ = busy
        let app = NSApplication.shared; app.setActivationPolicy(.accessory); let s = NSScreen.screens[0].frame, w = StageWindow(contentRect: CGRect(x: s.minX + 80, y: s.minY + 60, width: 960, height: 544), styleMask: [.borderless], backing: .buffered, defer: false); let v = Desk(frame: CGRect(x: 0, y: 0, width: 960, height: 544)); v.dock = dock; w.contentView = v; w.level = .init(rawValue: Int(CGWindowLevelForKey(.normalWindow)) - 1); w.orderBack(nil)
        NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .keyDown, .keyUp, .mouseMoved, .scrollWheel, .rightMouseDown]) { v.handle($0) ? nil : $0 }
        let stop = "/tmp/desk.stop"; try? FileManager.default.removeItem(atPath: stop); let end = { v.say(["end": ["open": v.open, "front": v.front, "url": v.url, "page": v.page, "note": v.note, "stray": v.stray, "toggles": v.toggles, "launches": v.opened]]); if let r = v.bitmapImageRepForCachingDisplay(in: v.bounds) { v.cacheDisplay(in: v.bounds, to: r); try? r.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "/tmp/desk.png")) }; exit(0) }
        v.say(["pid": getpid()]); DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { end() }; Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in if FileManager.default.fileExists(atPath: stop) { end() } }; app.run()
    }
}
