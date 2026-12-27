import XCTest
@testable import Live

final class PanelTests: XCTestCase {
    // Keep send and pause in a single actor turn. No screen, network or
    // microphone operation is allowed to start during these checks.
    func testEscapeThenReturnWhilePaused() async {
        await MainActor.run {
            let model = Model()
            model.stop()
            XCTAssertEqual(model.state, .off)
            model.typed = "  Show me the file\n"
            model.send()
            XCTAssertEqual(model.pending, "Show me the file")
            XCTAssertEqual(model.typed, "")
            XCTAssertEqual(model.words, model.pending)
            XCTAssertEqual(model.state, .connecting)
            XCTAssertFalse(model.mic)
            XCTAssertFalse(model.listening)
            model.toggle()
            XCTAssertNil(model.pending)
            XCTAssertEqual(model.state, .off)
        }
    }

    func testEscapeCancelsPendingRequest() async {
        await MainActor.run {
            let model = Model()
            model.typed = "Open my file"
            model.send()
            model.stop()
            XCTAssertNil(model.pending)
            XCTAssertEqual(model.state, .connecting)
            model.typed = "Search instead"
            model.send()
            XCTAssertEqual(model.pending, "Search instead")
            model.toggle()
            model.stop()
            XCTAssertEqual(model.state, .off)
        }
    }

    func testEmptyInputStaysPaused() async {
        await MainActor.run {
            let model = Model()
            model.typed = " \t\n"
            model.send()
            XCTAssertNil(model.pending)
            XCTAssertEqual(model.state, .off)
            XCTAssertFalse(model.listening)
        }
    }

    func testVoiceRequiresServerOrLocalRecognition() async {
        await MainActor.run {
            XCTAssertFalse(Model.allowsVoice(local: false, endpoint: ["asr": "0"]))
            XCTAssertTrue(Model.allowsVoice(local: true, endpoint: ["asr": "0"]))
            XCTAssertTrue(Model.allowsVoice(local: false, endpoint: ["asr": "1"]))
            XCTAssertTrue(Model.allowsVoice(local: false, endpoint: [:])) // old servers
        }
    }
}
