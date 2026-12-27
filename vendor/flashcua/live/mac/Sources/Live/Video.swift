import CoreMedia
import Foundation
import VideoToolbox

/// Whole pictures as H.265 from the Mac's video chip: each one is out before the next goes in (no reordering, no look-ahead), and refers to the one before.
final class Video {
    private var s: VTCompressionSession?, n: Int64 = 0
    private(set) var full = false                              // full colour resolution (4:4:4), else 4:2:0
    /// `quality` 0...1
    init?(_ w: Int, _ h: Int, quality: Double, full wantFull: Bool, fast: Bool = true, real: Bool = true, rate: Int = 10, low: Bool = false) {
        let spec: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true, kVTVideoEncoderSpecification_EnableLowLatencyRateControl: low]
        let src: [CFString: Any] = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA, kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
        guard VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h), codecType: kCMVideoCodecType_HEVC, encoderSpecification: spec as CFDictionary, imageBufferAttributes: src as CFDictionary, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &s) == noErr, let s else { return nil }
        func set(_ k: CFString, _ v: Any) -> Bool { VTSessionSetProperty(s, key: k, value: v as CFTypeRef) == noErr }
        if wantFull { full = set(kVTCompressionPropertyKey_ProfileLevel, "HEVC_Main444_AutoLevel" as CFString) }
        if !full { _ = set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_HEVC_Main_AutoLevel) }
        _ = set(kVTCompressionPropertyKey_RealTime, real); _ = set(kVTCompressionPropertyKey_MaximizePowerEfficiency, false); _ = set(kVTCompressionPropertyKey_AllowFrameReordering, false); _ = set(kVTCompressionPropertyKey_MaxFrameDelayCount, 0); _ = set(kVTCompressionPropertyKey_Quality, quality); _ = set(kVTCompressionPropertyKey_MaxKeyFrameInterval, 100000)
        if fast { _ = set(kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, true) }
        _ = set(kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2); _ = set(kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB); _ = set(kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2); _ = set(kVTCompressionPropertyKey_ExpectedFrameRate, rate)
        VTCompressionSessionPrepareToEncodeFrames(s)
    }
    /// One picture as an H.265 byte stream (start codes; with the parameter sets when it stands alone).
    func encode(_ p: CVPixelBuffer, alone: Bool = false) -> Data? {
        guard let s else { return nil }; n += 1; var out: Data?; let done = DispatchSemaphore(value: 0)
        let r = VTCompressionSessionEncodeFrame(s, imageBuffer: p, presentationTimeStamp: CMTime(value: n, timescale: 10), duration: .invalid, frameProperties: alone ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil, infoFlagsOut: nil) { st, _, b in if st == noErr, let b { out = Video.bytes(b) }; done.signal() }
        guard r == noErr else { return nil }; VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: CMTime(value: n, timescale: 10)); _ = done.wait(timeout: .now() + 1); return out
    }
    private static func bytes(_ b: CMSampleBuffer) -> Data? {
        guard let d = b.dataBuffer, let f = b.formatDescription else { return nil }; var o = Data(); let start = Data([0, 0, 0, 1])
        let a = (CMSampleBufferGetSampleAttachmentsArray(b, createIfNecessary: false) as? [[CFString: Any]])?.first; let key = !((a?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false)
        if key { var k = 0; CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(f, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &k, nalUnitHeaderLengthOut: nil)
            for i in 0..<k { var p: UnsafePointer<UInt8>?, z = 0; CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(f, parameterSetIndex: i, parameterSetPointerOut: &p, parameterSetSizeOut: &z, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil); if let p { o += start; o.append(p, count: z) } } }
        guard let x = try? d.dataBytes() else { return nil }; var i = 0
        while i + 4 <= x.count { let l = Int(x[i]) << 24 | Int(x[i + 1]) << 16 | Int(x[i + 2]) << 8 | Int(x[i + 3]); guard i + 4 + l <= x.count else { break }; o += start; o += x[i + 4..<i + 4 + l]; i += 4 + l }
        return o
    }
}
