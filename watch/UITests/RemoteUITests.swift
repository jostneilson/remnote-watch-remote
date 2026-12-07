import XCTest

/// Real taps against the built app, with the demo study device.
final class RemoteUITests: XCTestCase {
    private var app: XCUIApplication!

    private func launch(_ phase: String) {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment["DEMO"] = phase
        app.launch()
    }

    private func tap(_ label: String) {
        // Toolbar buttons appear twice in the accessibility tree.
        let button = app.buttons.matching(identifier: label).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 8), "no \(label) button")
        Thread.sleep(forTimeInterval: 0.5) // longer than the guard against double taps
        button.tap()
    }

    /// Corner buttons need a hold; a plain tap must do nothing.
    private func hold(_ label: String) {
        let button = app.buttons.matching(identifier: label).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 8), "no \(label) button")
        Thread.sleep(forTimeInterval: 0.5)
        button.press(forDuration: 0.8)
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testStudyASessionAndUndo() {
        launch("front")
        shot("1-front")
        tap("Reveal")
        XCTAssertTrue(app.buttons["Good"].waitForExistence(timeout: 5))
        shot("2-revealed")
        for rating in ["Again", "Hard", "Good"] {
            if rating != "Again" { tap("Reveal") }
            tap(rating)
        }
        XCTAssertTrue(app.staticTexts["Queue finished"].waitForExistence(timeout: 5))
        shot("3-done")
        tap("Undo") // a plain tap is ignored
        XCTAssertFalse(app.buttons["Reveal"].waitForExistence(timeout: 2), "a tap was enough to undo")
        hold("Undo")
        let undone = app.buttons["Reveal"].waitForExistence(timeout: 5)
        if !undone { shot("debug-after-undo"); print("TREE", app.debugDescription) }
        XCTAssertTrue(undone)
    }

    func testMultipleChoiceVerdict() {
        launch("mc")
        XCTAssertTrue(app.buttons["E"].waitForExistence(timeout: 8))
        shot("4-mc")
        tap("B")
        XCTAssertTrue(app.staticTexts["Wrong"].waitForExistence(timeout: 5))
        shot("5-wrong")
        tap("Again")
        XCTAssertTrue(app.buttons["Reveal"].waitForExistence(timeout: 5))
    }

    func testSettingsOpen() {
        launch("front")
        tap("Devices and settings")
        XCTAssertFalse(app.buttons["Mac"].waitForExistence(timeout: 2), "a tap opened settings")
        hold("Devices and settings")
        XCTAssertTrue(app.buttons["Mac"].waitForExistence(timeout: 5), "settings did not list the device")
        shot("6-settings")
    }
}
