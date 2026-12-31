import AppKit
import WebKit
import XCTest
@testable import CommandCenter

// REQ-SH-015: drive the native bridge and NSMenu actions without a visible window,
// a loaded document, or the real browser, clipboard or Chrome profile.
@MainActor final class SourceLinkMenuTests: XCTestCase {
    let exact = "https://example.com/source?label=a%2Bb&order=2#detail"
    let localOrigin = "http://127.0.0.1:1234"
    var shell: Shell!
    var directory: URL!
    var suite: String!
    var defaults: UserDefaults!
    var menus: [NSMenu] = []
    var point: NSPoint?
    var opened: [String] = [], copied: [String] = []
    var ioSucceeds = true

    override func setUpWithError() throws {
        _ = NSApplication.shared
        let backend = isolatedBackend()
        directory = backend.directory
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("browser"), withIntermediateDirectories: true)
        let manifest = """
        {"apiEpoch":1,"fingerprint":"\(String(repeating:"0",count:64))","imports":{}}
        """
        try Data(manifest.utf8).write(to: directory.appendingPathComponent("runtime.json"))
        let catalog = FunctionCatalog(commands: [], localSourceOrigins: [localOrigin])
        let resources = try NativeResources(directory: directory, catalog: catalog, runtime: SDKRuntime(directory: directory))
        suite = "source-menu-tests.\(UUID())"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        shell = Shell(resources: resources, backend: backend, clipboardWriter: { [unowned self] value in
            copied.append(value); return ioSucceeds
        }, externalOpener: { [unowned self] url in
            opened.append(url.absoluteString); return ioSucceeds
        }, cookieReader: ChromeCookieReader(chromeDirectory: directory.appendingPathComponent("chrome"), passwordProvider: { Data() }), defaults: defaults, showWindow: false)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        shell.web = FunctionWebView(frame: NSRect(x: 0, y: 0, width: 300, height: 200), configuration: configuration)
        shell.active = Invocation("LINK", "")
        shell.active!.phase = .interactive
        shell.sourceMenuPresenter = { [unowned self] menu, location, view in
            XCTAssertTrue(view === shell.web)
            XCTAssertFalse(shell.window.isVisible)
            menus.append(menu)
            point = location
        }
    }

    override func tearDownWithError() throws {
        shell = nil
        if let defaults, let suite { defaults.removePersistentDomain(forName: suite) }
        if let directory { try SDKRuntimeCache.queue.sync { try FileManager.default.removeItem(at: directory) } }
    }

    func request(_ url: String? = nil, entry: String = "root", token: String? = "root", generation: String? = nil, x: Double = 24, y: Double = 38) {
        var message: [String: Any] = ["kind": "sourceMenu", "entryId": entry, "url": url ?? exact, "x": x, "y": y]
        message["transitionToken"] = token
        shell.message(message, generation: generation ?? shell.active!.id)
    }

    func testMenuOpensAndCopiesExactlyTheSelectedLinkAndReportsFailures() throws {
        request()
        request("https://example.com/other")
        XCTAssertEqual(menus.count, 2)
        let menu = try XCTUnwrap(menus.first)
        XCTAssertEqual(menu.items.map(\.title), ["Open in browser", "Copy link"])
        XCTAssertEqual(point, NSPoint(x: 24, y: shell.web!.isFlipped ? 38 : 162))
        XCTAssertTrue(opened.isEmpty); XCTAssertTrue(copied.isEmpty)
        menu.performActionForItem(at: 0)
        menu.performActionForItem(at: 1)
        XCTAssertEqual(opened, [exact]); XCTAssertEqual(copied, [exact])
        XCTAssertEqual(shell.status.stringValue, "Copied link")
        XCTAssertFalse(shell.browserOpen)

        ioSucceeds = false
        menu.performActionForItem(at: 0)
        XCTAssertTrue(shell.status.stringValue.contains("could not open"))
        menu.performActionForItem(at: 1)
        XCTAssertTrue(shell.status.stringValue.contains("Could not copy"))
    }

    func testRequestRequiresAllowedURLPositionAndInteractiveDisplay() {
        for url in ["file:///example/source", "javascript:void(0)", "http://example.com", "https://user:pass@example.com", "http://127.0.0.1:1235"] {
            request(url)
            XCTAssertTrue(shell.status.stringValue.contains("Only HTTPS"))
        }
        request(entry: "covered")
        request(token: "old")
        request(token: nil)
        request(generation: "retired")
        request(x: .nan)
        request(y: 300)
        shell.active!.phase = .resolving
        request()
        XCTAssertTrue(menus.isEmpty)
        XCTAssertTrue(opened.isEmpty); XCTAssertTrue(copied.isEmpty)
    }

    func testActionsRecheckInputOwnerDisplayAndInvocation() throws {
        request()
        let menu = try XCTUnwrap(menus.first), invocation = try XCTUnwrap(shell.active)
        let view = try XCTUnwrap(shell.web)
        func checkExpired() {
            menu.performActionForItem(at: 0)
            menu.performActionForItem(at: 1)
            XCTAssertTrue(opened.isEmpty); XCTAssertTrue(copied.isEmpty)
        }
        shell.focusCommand()
        checkExpired()
        request()
        XCTAssertEqual(menus.count, 1)
        invocation.ownsInput = true
        shell.web = FunctionWebView(frame: view.frame, configuration: view.configuration)
        checkExpired()
        shell.web = view
        XCTAssertTrue(invocation.admitEntry("child", from: "root", depth: 2, kind: "push", token: "child-token"))
        invocation.phase = .interactive
        checkExpired()
        XCTAssertTrue(invocation.admitEntry("root", from: "child", depth: 1, kind: "back", token: "back-token"))
        invocation.phase = .interactive
        checkExpired()
        shell.active = Invocation("LINK", "")
        shell.active!.phase = .interactive
        checkExpired()
    }

    func testActionsRevalidateLocalSourceAtSelectionTime() throws {
        request(localOrigin + "/source")
        let menu = try XCTUnwrap(menus.first)
        shell.catalog = FunctionCatalog(commands: [], localSourceOrigins: [])
        menu.performActionForItem(at: 0)
        menu.performActionForItem(at: 1)
        XCTAssertTrue(opened.isEmpty); XCTAssertTrue(copied.isEmpty)
        XCTAssertEqual(shell.status.stringValue, "This source is no longer allowed.")
    }
}
