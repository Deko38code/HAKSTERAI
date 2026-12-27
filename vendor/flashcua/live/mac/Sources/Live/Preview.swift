import AppKit
import ScreenCaptureKit
import SwiftUI

/// Pictures of the pill in each of its states, over a picture of a screen, all behind the desktop picture: live pill <background.png> <dir>
@MainActor enum Preview {
    static func run() {
        let app = NSApplication.shared; app.setActivationPolicy(.accessory)
        let bg = args.first.flatMap { NSImage(contentsOfFile: $0) }, dir = args.count > 1 ? args[1] : "/tmp", tag = opt("tag") ?? ""
        func pill(_ set: (Model) -> Void) -> AnyView { let m = Model(); set(m); return AnyView(Pill(m: m, preview: true)) }
        let states: [(String, AnyView)] = [
            ("idle", pill { _ in }),
            ("listening", pill { m in m.state = .ready; m.level = 0.35 }),
            ("working", pill { m in m.state = .working; m.words = "Find the cheapest flight to New York on Christmas" }),
            ("typing", pill { m in m.typed = "can you open and expand cheapest flight from pittsburgh to new york on christmas on google flights" }),
            ("answer", pill { m in m.state = .ready; m.words = "The cheapest is JetBlue at $102, nonstop at 6:20 AM." }),
            ("done", pill { m in m.state = .ready; m.result = "The cheapest Christmas flight is JetBlue at $102, nonstop, 6:20 AM to 7:59 AM (PIT to JFK). I opened its details." }),
            ("note", AnyView(NoteView(text: "Wi-Fi settings are here: click the Wi-Fi icon, then Wi-Fi Settings") {}.padding(.top, 40))),
        ]
        Task { @MainActor in
            for (name, view) in states {
                let size = CGSize(width: 560, height: 200)
                let v = NSHostingView(rootView: ZStack(alignment: .top) {
                    if let bg { Image(nsImage: bg).resizable().aspectRatio(contentMode: .fill).frame(width: size.width, height: size.height) } else { Color(white: 0.12) }
                    view
                }.frame(width: size.width, height: size.height).clipped())
                let w = NSWindow(contentRect: CGRect(origin: CGPoint(x: 40, y: 40), size: size), styleMask: [.borderless], backing: .buffered, defer: false); w.contentView = v
                w.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1); w.orderFrontRegardless()      // (behind the desktop picture: not seen)
                try? await Task.sleep(for: .milliseconds(700))
                do {
                    let c = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                    guard let sw = c.windows.first(where: { $0.windowID == CGWindowID(w.windowNumber) }) else { print(name, "no window"); continue }
                    let cfg = SCStreamConfiguration(); cfg.width = Int(size.width * 2); cfg.height = Int(size.height * 2); cfg.showsCursor = false; cfg.ignoreShadowsSingleWindow = true
                    let img = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: sw), configuration: cfg)
                    try NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/pill\(tag)_\(name).png")); print(name, "ok")
                } catch { print(name, error) }
                w.orderOut(nil)
            }
            exit(0)
        }
        app.run()
    }

    /// The real pill window, behind the desktop picture, as it widens, narrows and shows more: its frame, and a picture each time. live pilltest <dir>
    static func live() {
        let app = NSApplication.shared; app.setActivationPolicy(.accessory); let dir = args.first ?? "/tmp", m = LiveApp.model
        let p = LiveApp.makePanel(level: NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)); p.orderFrontRegardless()
        Task { @MainActor in
            func shot(_ name: String, after ms: Int) async {
                try? await Task.sleep(for: .milliseconds(ms)); let f = p.frame, v = p.contentView!.subviews.first.map { "\($0.frame)" } ?? ""; print(name, "window", f, v)
                do {
                    let c = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                    guard let sw = c.windows.first(where: { $0.windowID == CGWindowID(p.windowNumber) }) else { print(name, "no window"); return }
                    let cfg = SCStreamConfiguration(); cfg.width = Int(f.width * 2); cfg.height = Int(f.height * 2); cfg.showsCursor = false; cfg.ignoreShadowsSingleWindow = true
                    let img = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: sw), configuration: cfg)
                    let rep = NSBitmapImageRep(cgImage: img); try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(dir)/live_\(name).png"))
                    var touch = 0; for x in 0..<rep.pixelsWide { for y in [0, 1, rep.pixelsHigh - 2, rep.pixelsHigh - 1] where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.02 { touch += 1 } }
                    for y in 0..<rep.pixelsHigh { for x in [0, 1, rep.pixelsWide - 2, rep.pixelsWide - 1] where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.02 { touch += 1 } }
                    print(name, touch == 0 ? "clean" : "CUT: \(touch) pixels at the edge")
                } catch { print(name, error) }
            }
            let long = "Flight is booked into the cart: JetBlue B6 1198, PIT to JFK, Fri Dec 25, 6:20 to 7:59 AM nonstop, Main Basic, total $128.40. Checkout is now on the Traveler details page; fill in your name, date of birth and contact details there, then pay. I did not enter any payment details."
            await shot("00_idle", after: 600)
            m.typed = "can you open and expand cheapest flight from pittsburgh to new york on christmas on google flights"
            await shot("01_wide_a", after: 60); await shot("01_wide_b", after: 800)
            m.typed = long + " " + long; await shot("02_typed_long", after: 800)
            m.typed = ""; await shot("03_narrow_a", after: 60); await shot("03_narrow_b", after: 800)
            m.state = .working; m.words = "Find the cheapest flight to New York on Christmas"; await shot("04_working", after: 800)
            m.words = "open google flights and find me the cheapest nonstop flight from pittsburgh to new york on christmas day, then put it in the cart and stop before paying"; await shot("05_working_long", after: 800)
            m.state = .ready; m.result = "Done."; await shot("06_done_short", after: 800)
            m.result = long; await shot("07_done_long", after: 800)
            m.result = long + " " + long + " " + long; await shot("08_done_very_long", after: 800)
            m.failed = true; m.result = "The site asked for a sign-in, so I stopped."; await shot("09_failed", after: 800)
            m.failed = false; m.result = ""; m.problem = "Allow Live under Privacy & Security: Accessibility, then start it again"; await shot("10_problem", after: 800)
            m.problem = ""; m.typed = "x"; m.result = long; await shot("11_typing_with_result", after: 800)
            m.typed = ""; m.result = ""; m.words = ""; await shot("12_back_a", after: 60); await shot("12_back_b", after: 800)
            exit(0)
        }
        app.run()
    }
}
