import AppKit
import QuartzCore
import SwiftUI

/// On top of the screen, for the user only: the capture leaves out this app's windows, and every click goes through.
/// The agent's own cursor (a small black arrowhead) glides to where it acts, with a faint ring when it clicks;
/// what it draws for the user (point!, mark!, arrow!) fades after 5 s; its notes (note!) stay until the user closes them (×) or clear!.
@MainActor final class Overlay {
    static let shared = Overlay()
    static let ink = NSColor(red: 0.16, green: 0.47, blue: 1.0, alpha: 1)
    var glide = 0.15                                           // s from one place to the next
    private var panel: NSPanel?, area = CGRect.zero, scale: CGFloat = 2, shown = false, busy = false
    private let host = CALayer(), root = CALayer(), marks = CALayer(), cursor = CAShapeLayer()
    private var idle: DispatchWorkItem?, drawings: [CALayer] = [], notes: [NSPanel] = []
    static let lasts = 5.0                                     // s a pointer, circle or arrow stays; the cursor too, when it does not move

    /// Over what the picture shows: `r` in global points, top-left origin (as CGEvent's).
    func cover(_ r: CGRect) {
        guard r.width > 1 else { return }
        if panel == nil { build() }
        if r != area {
            area = r; let top = NSScreen.screens[0].frame.height, f = CGRect(x: r.minX, y: top - r.maxY, width: r.width, height: r.height)
            panel!.setFrame(f, display: false); scale = NSScreen.screens.first { $0.frame.intersects(f) }?.backingScaleFactor ?? 2
            CATransaction.begin(); CATransaction.setDisableActions(true); root.frame = CGRect(origin: .zero, size: r.size); marks.frame = root.bounds; cursor.contentsScale = scale; CATransaction.commit()
        }
        panel!.orderFrontRegardless()
    }

    private func build() {
        let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isOpaque = false; p.backgroundColor = .clear; p.hasShadow = false; p.ignoresMouseEvents = true; p.level = .screenSaver; p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        let v = NSView(); v.layer = host; v.wantsLayer = true; host.addSublayer(root); p.contentView = v; panel = p
        root.addSublayer(marks); root.addSublayer(cursor)
        // an arrowhead pointing up and to the left, its tip at the layer's position (y up)
        let a = CGMutablePath(); a.move(to: .zero); a.addLine(to: CGPoint(x: 6.6, y: -17.5)); a.addLine(to: CGPoint(x: 8.9, y: -8.9)); a.addLine(to: CGPoint(x: 17.5, y: -6.6)); a.closeSubpath()
        cursor.path = a; cursor.fillColor = NSColor.black.cgColor; cursor.strokeColor = NSColor.white.cgColor; cursor.lineWidth = 1.8; cursor.lineJoin = .round
        cursor.shadowColor = NSColor.black.cgColor; cursor.shadowOpacity = 0.3; cursor.shadowRadius = 2.5; cursor.shadowOffset = CGSize(width: 0, height: -1); cursor.opacity = 0
    }
    private func local(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x - area.minX, y: area.maxY - p.y) }

    /// While it works the cursor stays a while where it was; once it is done, it goes sooner.
    func working(_ on: Bool) { guard panel != nil, on != busy else { return }; busy = on; rest() }

    /// One step of the agent, before it is carried out: what it is, its points (global), and its text (a note's).
    func act(_ name: String, _ p: [CGPoint], _ text: String) {
        guard panel != nil else { return }
        switch name {
        case "click", "double", "triple", "right", "middle", "mousedown": if let q = p.first { go(q); ring(q, n: ["double": 2, "triple": 3][name] ?? 1) }
        case "move", "mouseup", "scroll": if let q = p.first { go(q) }
        case "drag": if p.count == 2 { go(p[0]); DispatchQueue.main.asyncAfter(deadline: .now() + glide) { self.go(p[1], slow: true) } }
        case "point": if let q = p.first { go(q); point(q) }
        case "note": if let q = p.first { go(q); note(q, text) }
        case "mark": if p.count == 2 { mark(p[0], p[1]) }
        case "arrow": if p.count == 2 { arrow(p[0], p[1]) }
        case "clear": clear()
        default: break
        }
    }

    private func go(_ g: CGPoint, slow: Bool = false) {
        idle?.cancel(); let first = !shown; shown = true
        CATransaction.begin(); CATransaction.setAnimationDuration(first ? 0 : slow ? glide * 2 : glide); CATransaction.setAnimationTimingFunction(.init(controlPoints: 0.25, 0.8, 0.25, 1))
        cursor.position = local(g); CATransaction.commit()
        if first { CATransaction.begin(); CATransaction.setAnimationDuration(0.12); cursor.opacity = 1; CATransaction.commit() }
        rest()
    }
    /// Gone a while after its last step: 5 s while it works, 2 s once it is done.
    private func rest() {
        idle?.cancel(); guard shown else { return }
        let w = DispatchWorkItem { [weak self] in guard let self else { return }; self.shown = false; CATransaction.begin(); CATransaction.setAnimationDuration(0.35); self.cursor.opacity = 0; CATransaction.commit() }
        idle = w; DispatchQueue.main.asyncAfter(deadline: .now() + (busy ? Overlay.lasts : 2), execute: w)
    }
    /// A faint ring where it clicks, one per click.
    private func ring(_ g: CGPoint, n: Int) {
        let c = local(g)
        for k in 0..<n {
            let l = CAShapeLayer(); l.contentsScale = scale; l.path = CGPath(ellipseIn: CGRect(x: -13, y: -13, width: 26, height: 26), transform: nil); l.position = c
            l.fillColor = NSColor(white: 1, alpha: 0.12).cgColor; l.strokeColor = NSColor(white: 1, alpha: 0.7).cgColor; l.lineWidth = 1.2; l.opacity = 0
            l.shadowColor = NSColor.black.cgColor; l.shadowOpacity = 0.35; l.shadowRadius = 1.5; l.shadowOffset = .zero; marks.addSublayer(l)
            let s = CABasicAnimation(keyPath: "transform.scale"); s.fromValue = 0.6; s.toValue = 1.15
            let o = CAKeyframeAnimation(keyPath: "opacity"); o.values = [0, 1, 0]; o.keyTimes = [0, 0.25, 1]
            let a = CAAnimationGroup(); a.animations = [s, o]; a.duration = 0.45; a.beginTime = CACurrentMediaTime() + Double(k) * 0.1; a.timingFunction = .init(name: .easeOut); a.fillMode = .backwards
            CATransaction.begin(); CATransaction.setCompletionBlock { l.removeFromSuperlayer() }; l.add(a, forKey: "ring"); CATransaction.commit()
        }
    }

    // ---- drawings for the user: they fade by themselves
    private func keep(_ l: CALayer, draw: Bool = false) {
        l.contentsScale = scale; marks.addSublayer(l); drawings.append(l)
        DispatchQueue.main.asyncAfter(deadline: .now() + Overlay.lasts) { [weak self] in
            guard let self, self.drawings.contains(where: { $0 === l }) else { return }; self.drawings.removeAll { $0 === l }
            CATransaction.begin(); CATransaction.setAnimationDuration(0.5); CATransaction.setCompletionBlock { l.removeFromSuperlayer() }; l.opacity = 0; CATransaction.commit()
        }
        if let s = l as? CAShapeLayer, draw { let a = CABasicAnimation(keyPath: "strokeEnd"); a.fromValue = 0; a.toValue = 1; a.duration = 0.3; a.timingFunction = .init(name: .easeInEaseOut); s.add(a, forKey: "draw") }
        else { let a = CABasicAnimation(keyPath: "opacity"); a.fromValue = 0; a.toValue = 1; a.duration = 0.18; l.add(a, forKey: "in") }
    }
    private func halo(_ l: CALayer) { l.shadowColor = NSColor.white.cgColor; l.shadowOpacity = 0.9; l.shadowRadius = 1.5; l.shadowOffset = .zero }
    private func point(_ g: CGPoint) {
        let l = CAShapeLayer(); l.path = CGPath(ellipseIn: CGRect(x: -22, y: -22, width: 44, height: 44), transform: nil); l.position = local(g)
        l.fillColor = Overlay.ink.withAlphaComponent(0.12).cgColor; l.strokeColor = Overlay.ink.cgColor; l.lineWidth = 2.5; halo(l); keep(l, draw: true)
    }
    /// A note in a small window of its own, so that its × can be clicked (the rest of the overlay lets every click through). Its corner is at the place.
    private func note(_ g: CGPoint, _ text: String) {
        var close: () -> Void = {}
        let v = NSHostingView(rootView: NoteView(text: text) { close() }), s = v.fittingSize, top = NSScreen.screens[0].frame.height
        var o = CGPoint(x: g.x - 6, y: top - g.y + 6 - s.height)                                   // (the view has a margin of 10 for the ×)
        if g.x - 6 + s.width > area.maxX { o.x = g.x + 6 - s.width }; if g.y - 6 + s.height > area.maxY { o.y = top - g.y - 6 }
        let p = NSPanel(contentRect: CGRect(origin: o, size: s), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.contentView = v; p.isOpaque = false; p.backgroundColor = .clear; p.hasShadow = false; p.level = .screenSaver; p.hidesOnDeactivate = false; p.becomesKeyOnlyIfNeeded = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]; p.alphaValue = 0; p.orderFrontRegardless(); notes.append(p)
        NSAnimationContext.runAnimationGroup { $0.duration = 0.18; p.animator().alphaValue = 1 }
        close = { [weak self, weak p] in guard let p else { return }; self?.notes.removeAll { $0 === p }; NSAnimationContext.runAnimationGroup({ $0.duration = 0.15; p.animator().alphaValue = 0 }, completionHandler: { p.orderOut(nil) }) }
    }
    private func mark(_ a: CGPoint, _ b: CGPoint) {
        let p = local(a), q = local(b), r = CGRect(x: min(p.x, q.x), y: min(p.y, q.y), width: abs(p.x - q.x), height: abs(p.y - q.y)).insetBy(dx: -10, dy: -8)
        let l = CAShapeLayer(); l.path = CGPath(roundedRect: r, cornerWidth: min(14, r.height / 2), cornerHeight: min(14, r.height / 2), transform: nil)
        l.fillColor = Overlay.ink.withAlphaComponent(0.08).cgColor; l.strokeColor = Overlay.ink.cgColor; l.lineWidth = 2.5; halo(l); keep(l, draw: true)
    }
    private func arrow(_ a: CGPoint, _ b: CGPoint) {
        let p = local(a), q = local(b), ang = atan2(q.y - p.y, q.x - p.x), h: CGFloat = 14, path = CGMutablePath()
        path.move(to: p); path.addLine(to: q)
        for s in [-1.0, 1.0] { path.move(to: q); path.addLine(to: CGPoint(x: q.x - h * cos(ang + s * 0.5), y: q.y - h * sin(ang + s * 0.5))) }
        let l = CAShapeLayer(); l.path = path; l.fillColor = nil; l.strokeColor = Overlay.ink.cgColor; l.lineWidth = 3; l.lineCap = .round; l.lineJoin = .round; halo(l); keep(l, draw: true)
    }
    func clear() {
        let n = notes; notes = []; n.forEach { $0.orderOut(nil) }
        let gone = drawings; drawings = []
        CATransaction.begin(); CATransaction.setAnimationDuration(0.2); CATransaction.setCompletionBlock { gone.forEach { $0.removeFromSuperlayer() } }; gone.forEach { $0.opacity = 0 }; CATransaction.commit()
    }
    /// Everything off at once (stop, pause).
    func reset() { busy = false; clear(); idle?.cancel(); shown = false; cursor.opacity = 0 }
}

/// A note: dark glass, white text, and a × to close it.
struct NoteView: View {
    let text: String, close: () -> Void
    var body: some View {
        Text(text).font(.system(size: 14, weight: .medium)).foregroundStyle(.white).multilineTextAlignment(.leading).frame(maxWidth: 300, alignment: .leading).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14).padding(.vertical, 10).background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(.black.opacity(0.42))).glassEffect(.regular.tint(.black.opacity(0.5)), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(alignment: .topLeading) {
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 8.5, weight: .bold)).foregroundStyle(.white.opacity(0.85)).frame(width: 20, height: 20).contentShape(Circle()) }
                    .buttonStyle(.plain).background(Circle().fill(.black.opacity(0.42))).glassEffect(.regular.tint(.black.opacity(0.5)), in: Circle()).offset(x: -7, y: -7).help("Close")
            }
            .padding(10).environment(\.colorScheme, .dark)
    }
}
