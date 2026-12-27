import AppKit
import CLiveNet
import CoreImage
import ScreenCaptureKit

/// The newest picture of a display (without our own windows) or of one window, and what changed in it since the last one sent.
final class Eyes: NSObject, SCStreamOutput, SCStreamDelegate {
    nonisolated(unsafe) static var w = 1280, h = 736                 // the size of the pictures sent, the whole screen squeezed to it; --size / defaults "size" WxH, multiples of 32
    static let tile = 32
    static func use(_ s: String?) { let x = (s ?? "").split(separator: "x").compactMap { Int($0) }; if x.count == 2, x.allSatisfy({ (32...65504).contains($0) && $0 % tile == 0 }) { w = x[0]; h = x[1] } }
    private var stream: SCStream?, newest: CVPixelBuffer?, shownAt = 0.0
    private let lock = NSLock(), q = DispatchQueue(label: "eyes", qos: .userInteractive)
    var exactOnly = false, fps = 60
    /// For checking the transport: what was really on the screen, one picture per frame sent, as <folder>/<n>.jpg
    var truth: String?, count = 0
    private func keep(_ p: CVPixelBuffer) { guard let truth else { return }; let i = CIImage(cvPixelBuffer: p), n = count; count += 1; try? CIContext().writeJPEGRepresentation(of: i, to: URL(fileURLWithPath: "\(truth)/\(n).jpg"), colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.85]) }
    private var prev = [UInt8](repeating: 0, count: w * h * 4), have = false
    private var video: Video?, alone = true   // H.265 for large changes; `alone`: the next one must not refer to an earlier one
    /// For a new connection: the other side knows nothing yet.
    func forget() { lock.lock(); again = true; lock.unlock() }
    private var again = true, filmed: UInt16 = 0, open = false
    private(set) var came = 0                 // pictures so far
    private(set) var area = CGRect.zero       // in global points, what the picture shows

    // A pause or display change can arrive while either ScreenCaptureKit call
    // is suspended. Only the current start may publish a frame or its geometry.
    private var captureID = 0
    private func begin() -> Int {
        lock.lock(); defer { lock.unlock() }
        captureID += 1
        return captureID
    }
    private func install(_ source: SCStream, in frame: CGRect, for id: Int) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard id == captureID else { return false }
        stream = source
        area = frame
        open = true
        return true
    }
    private func current(_ source: SCStream) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return stream === source
    }
    func start(window pid: pid_t?) async throws {
        let id = begin()
        let frame: CGRect
        let c = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false); let filter: SCContentFilter
        if let pid {
            guard let win = c.windows.filter({ $0.owningApplication?.processID == pid && $0.frame.width > 200 }).max(by: { $0.frame.width < $1.frame.width }) else { throw NSError(domain: "no window of that process", code: 1) }
            filter = SCContentFilter(desktopIndependentWindow: win); frame = win.frame
        } else {
            let main = CGMainDisplayID(); guard let d = c.displays.first(where: { $0.displayID == main }) ?? c.displays.first else { throw NSError(domain: "no display", code: 1) }
            filter = SCContentFilter(display: d, excludingApplications: c.applications.filter { $0.processID == getpid() }, exceptingWindows: []); frame = d.frame
        }
        let s = SCStreamConfiguration(); s.width = Eyes.w; s.height = Eyes.h; s.scalesToFit = true; s.preservesAspectRatio = false; s.pixelFormat = kCVPixelFormatType_32BGRA; s.colorSpaceName = CGColorSpace.sRGB
        s.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps)); s.queueDepth = 4; s.showsCursor = Eyes.agent == nil; s.ignoreShadowsSingleWindow = true; s.capturesAudio = false
        let st = SCStream(filter: filter, configuration: s, delegate: self)
        try st.addStreamOutput(self, type: .screen, sampleHandlerQueue: q)
        guard install(st, in: frame, for: id) else { throw CancellationError() }
        try await st.startCapture()
        if !current(st) {
            st.stopCapture { _ in }
            throw CancellationError()
        }
    }
    func stream(_ s: SCStream, didOutputSampleBuffer b: CMSampleBuffer, of t: SCStreamOutputType) {
        guard t == .screen, let a = (CMSampleBufferGetSampleAttachmentsArray(b, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first, let st = a[.status] as? Int, st == SCFrameStatus.complete.rawValue, let p = b.imageBuffer else { return }
        let at = (a[.displayTime] as? UInt64).map { Clock.ms($0) } ?? Clock.ms(); lock.lock(); if open, s === stream { newest = p; shownAt = at; came += 1 }; lock.unlock()
    }
    func stream(_ s: SCStream, didStopWithError e: Error) { FileHandle.standardError.write("capture stopped: \(e)\n".data(using: .utf8)!); if current(s) { blind() } }
    /// The system has ended the capture (a display has gone, the screen is locked). The last picture is not the screen any more: none is sent, so nothing is clicked either.
    func blind() { lock.lock(); let was = open; newest = nil; again = true; lock.unlock(); if was { onBlind?() } }
    var onBlind: (() -> Void)?
    /// Nothing is captured any more; `start` begins afresh.
    func stop() {
        lock.lock()
        captureID += 1
        let previous = stream
        stream = nil
        open = false
        newest = nil
        again = true
        lock.unlock()
        previous?.stopCapture { _ in }
    }

    /// What to send: nil before the first picture; `whole`: not a difference; an empty payload: nothing changed. `shown`: when the picture was on the screen.
    func look(rate: () -> Double = { 1e9 }) -> (payload: Data, whole: Bool, shown: Double, tiles: Int)? {
        lock.lock(); let p = newest, at = shownAt, fresh = again; if p != nil { again = false }; lock.unlock(); guard let p else { return nil }; if fresh { have = false; alone = true }
        keep(p)
        CVPixelBufferLockBaseAddress(p, .readOnly); defer { CVPixelBufferUnlockBaseAddress(p, .readOnly) }
        let (w, h, t) = (Eyes.w, Eyes.h, Eyes.tile), tw = w / t, th = h / t, stride = CVPixelBufferGetBytesPerRow(p); let src = CVPixelBufferGetBaseAddress(p)!.assumingMemoryBound(to: UInt8.self)
        var mask = [UInt8](repeating: 0, count: tw * th); let first = !have; have = true
        return prev.withUnsafeMutableBufferPointer { prev in mask.withUnsafeMutableBufferPointer { mask in
            let old = prev.baseAddress!, m = mask.baseAddress!
            DispatchQueue.concurrentPerform(iterations: th) { y in                     // a band of tiles each
                for r in y * t..<(y + 1) * t { let a = src + r * stride, b = old + r * w * 4
                    if memcmp(a, b, w * 4) != 0 { for x in 0..<tw where m[y * tw + x] == 0 { if Eyes.differs(a + x * t * 4, b + x * t * 4) { m[y * tw + x] = 1 } } } }
                for x in 0..<tw where first || m[y * tw + x] != 0 { for r in y * t..<(y + 1) * t { memcpy(old + (r * w + x * t) * 4, src + r * stride + x * t * 4, t * 4) } }
            }
            let list = (0..<tw * th).filter { first || m[$0] != 0 }; if list.isEmpty { return (Data(), false, at, 0) }
            var bits = [UInt8](repeating: 0, count: (tw * th + 7) / 8); for i in list { bits[i >> 3] |= 1 << UInt8(i & 7) }
            // Exact tiles, or H.265? Whichever is there sooner: tiles are about 1,000 bytes each and quick to pack, H.265 takes ~13 ms on both ends but at most ~80 KB.
            let mbit = max(1, rate() / 1e6), c = Double(list.count), exact = c * (0.0077 + 8 / mbit), film = 13 + 0.3 * Double(list.count) / mbit
            if first || (film < exact && !exactOnly) {
                if video == nil { video = Video(w, h, quality: 0.75, full: true, real: false) }
                if let x = video?.encode(p, alone: alone) { let a = alone; alone = false; if a { filmed = 0 }; var d = Data("H265".utf8); d.append(a ? 1 : 0); d.append(UInt8(t)); d.append(UInt8(filmed & 255)); d.append(UInt8(filmed >> 8)); filmed &+= 1; d.append(contentsOf: bits); d.append(x); return (d, first, at, list.count) }
                video = nil; alone = true
            }
            if first { var rgb = [UInt8](repeating: 0, count: w * h * 3); rgb.withUnsafeMutableBufferPointer { o in var k = 0; for i in 0..<w * h { o[k] = old[i * 4 + 2]; o[k + 1] = old[i * 4 + 1]; o[k + 2] = old[i * 4]; k += 3 } }; return (Data("KEY1".utf8) + Eyes.deflate(rgb), true, at, tw * th) }
            var rgb = [UInt8](repeating: 0, count: list.count * t * t * 3)
            rgb.withUnsafeMutableBufferPointer { o in let o = o.baseAddress!
                DispatchQueue.concurrentPerform(iterations: list.count) { n in let i = list[n], y = i / tw, x = i % tw; var k = n * t * t * 3
                    for r in 0..<t { var s = old + ((y * t + r) * w + x * t) * 4; for _ in 0..<t { o[k] = s[2]; o[k + 1] = s[1]; o[k + 2] = s[0]; k += 3; s += 4 } } } }
            var d = Data("RTD1".utf8); func u16(_ v: Int) { d.append(UInt8(v & 255)); d.append(UInt8(v >> 8)) }
            let z = rgb.count > 2048 ? Eyes.deflate(rgb) : Data(); let use = !z.isEmpty && z.count < rgb.count * 9 / 10
            u16(t); u16(use ? 1 : 0); u16(list.count & 0xFFFF); u16(list.count >> 16); d.append(contentsOf: bits); d.append(use ? z : Data(rgb)); return (d, false, at, list.count)
        } }
    }
    /// 32 pixels: is any value more than 3 away?
    @inline(__always) static func differs(_ a: UnsafePointer<UInt8>, _ b: UnsafePointer<UInt8>) -> Bool {
        var far: UInt64 = 0
        for k in stride(from: 0, to: 128, by: 16) { let x = UnsafeRawPointer(a + k).loadUnaligned(as: SIMD16<UInt8>.self), y = UnsafeRawPointer(b + k).loadUnaligned(as: SIMD16<UInt8>.self); let d = (pointwiseMax(x, y) &- pointwiseMin(x, y)) & SIMD16(repeating: 0xFC); let u = unsafeBitCast(d, to: SIMD2<UInt64>.self); far |= u[0] | u[1] }
        return far != 0
    }
    /// Where the pointer is in the picture, in RIL's 0...999; nil if it is on another screen.
    /// The agent's own pointer, when it has one apart from the user's (Hands.keepPointer): the model is told where that one is, and the real one is left out of the picture.
    nonisolated(unsafe) static var agent: (() -> CGPoint)?
    func pointer() -> (UInt16, UInt16)? { guard let p = Eyes.agent?() ?? CGEvent(source: nil)?.location, area.width > 1, area.contains(p) else { return nil }; return (UInt16((p.x - area.minX) / (area.width - 1) * 999), UInt16((p.y - area.minY) / (area.height - 1) * 999)) }
    static func deflate(_ b: [UInt8]) -> Data { var n = compressBound(UInt(b.count)); var o = Data(count: Int(n)); _ = o.withUnsafeMutableBytes { compress2($0.bindMemory(to: UInt8.self).baseAddress!, &n, b, UInt(b.count), 1) }; return o.prefix(Int(n)) }
}
