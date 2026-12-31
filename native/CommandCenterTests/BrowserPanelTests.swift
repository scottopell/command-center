import XCTest
import WebKit
import CommonCrypto
import CryptoKit
import SQLite3
@testable import CommandCenter

private func encryptChromeCookieValue(_ value: String, hostKey: String, password: Data, schemaVersion: Int) throws -> Data {
    let key = try ChromeCookieReader.deriveAESKey(from: password)
    var payload = Data()
    if schemaVersion >= 24 {
        payload.append(Data(SHA256.hash(data: Data(hostKey.utf8))))
    }
    payload.append(Data(value.utf8))

    let iv = Data(repeating: 0x20, count: kCCBlockSizeAES128)
    var out = Data(count: payload.count + kCCBlockSizeAES128)
    var outLength: size_t = 0
    let status: CCCryptorStatus = out.withUnsafeMutableBytes { outBytes in
        payload.withUnsafeBytes { inBytes in
            key.withUnsafeBytes { keyBytes in
                iv.withUnsafeBytes { ivBytes in
                    CCCrypt(
                        CCOperation(kCCEncrypt),
                        CCAlgorithm(kCCAlgorithmAES),
                        CCOptions(kCCOptionPKCS7Padding),
                        keyBytes.baseAddress,
                        key.count,
                        ivBytes.baseAddress,
                        inBytes.baseAddress,
                        payload.count,
                        outBytes.baseAddress,
                        outBytes.count,
                        &outLength
                    )
                }
            }
        }
    }
    XCTAssertEqual(status, CCCryptorStatus(kCCSuccess))
    var prefixed = Data("v10".utf8)
    prefixed.append(out.prefix(outLength))
    return prefixed
}

private struct CookieFixtureRow {
    let hostKey: String
    let name: String
    let plainValue: String
    let encryptedValue: Data
    let path: String
    let expiresUTC: Int64
    let isSecure: Int32
    let isHTTPOnly: Int32
    let hasExpires: Int32
    let sameSite: Int32
}

private func writeSyntheticChromeDB(at url: URL, version: Int, rows: [CookieFixtureRow]) throws {
    var db: OpaquePointer?
    XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
    defer { sqlite3_close(db) }

    let schema = """
    CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
    CREATE TABLE cookies(
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        encrypted_value BLOB NOT NULL,
        path TEXT NOT NULL,
        expires_utc INTEGER NOT NULL,
        is_secure INTEGER NOT NULL,
        is_httponly INTEGER NOT NULL,
        has_expires INTEGER NOT NULL,
        samesite INTEGER NOT NULL
    );
    INSERT INTO meta(key, value) VALUES ('version', '\(version)');
    """
    XCTAssertEqual(sqlite3_exec(db, schema, nil, nil, nil), SQLITE_OK)

    let sql = """
    INSERT INTO cookies(host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, has_expires, samesite)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    """
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    for row in rows {
        var stmt: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(db, sql, -1, &stmt, nil), SQLITE_OK)
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, row.hostKey, -1, transient)
        sqlite3_bind_text(stmt, 2, row.name, -1, transient)
        sqlite3_bind_text(stmt, 3, row.plainValue, -1, transient)
        _ = row.encryptedValue.withUnsafeBytes { bytes in
            sqlite3_bind_blob(stmt, 4, bytes.baseAddress, Int32(row.encryptedValue.count), transient)
        }
        sqlite3_bind_text(stmt, 5, row.path, -1, transient)
        sqlite3_bind_int64(stmt, 6, row.expiresUTC)
        sqlite3_bind_int(stmt, 7, row.isSecure)
        sqlite3_bind_int(stmt, 8, row.isHTTPOnly)
        sqlite3_bind_int(stmt, 9, row.hasExpires)
        sqlite3_bind_int(stmt, 10, row.sameSite)
        XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
    }
}

private func chromeTimestamp(from date: Date) -> Int64 {
    Int64((date.timeIntervalSince1970 + 11_644_473_600.0) * 1_000_000.0)
}

final class ChromeCookieReaderTests: XCTestCase {
    var tempRoot: URL!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent("cc-cookie-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    func testDecryptsV24AndV23CookiesFiltersDomainAndExpiryAndNeverWritesSource() throws {
        let password = Data("test-chrome-safe-storage-secret".utf8)
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let future = chromeTimestamp(from: now.addingTimeInterval(3600))
        let past = chromeTimestamp(from: now.addingTimeInterval(-3600))

        // v24 profile (Default)
        let defaultDir = tempRoot.appendingPathComponent("Default", isDirectory: true)
        try FileManager.default.createDirectory(at: defaultDir, withIntermediateDirectories: true)
        let v24DB = defaultDir.appendingPathComponent("Cookies")
        try writeSyntheticChromeDB(at: v24DB, version: 24, rows: [
            CookieFixtureRow(
                hostKey: ".datadoghq.com", name: "dd_session", plainValue: "",
                encryptedValue: try encryptChromeCookieValue("tok-v24-parent", hostKey: ".datadoghq.com", password: password, schemaVersion: 24),
                path: "/", expiresUTC: future, isSecure: 1, isHTTPOnly: 1, hasExpires: 1, sameSite: 1
            ),
            CookieFixtureRow(
                hostKey: "app.datadoghq.com", name: "host_only", plainValue: "",
                encryptedValue: try encryptChromeCookieValue("tok-host-only", hostKey: "app.datadoghq.com", password: password, schemaVersion: 24),
                path: "/dash", expiresUTC: 0, isSecure: 1, isHTTPOnly: 0, hasExpires: 0, sameSite: 2
            ),
            CookieFixtureRow(
                hostKey: ".datadoghq.com", name: "expired_tok", plainValue: "",
                encryptedValue: try encryptChromeCookieValue("should-skip", hostKey: ".datadoghq.com", password: password, schemaVersion: 24),
                path: "/", expiresUTC: past, isSecure: 1, isHTTPOnly: 1, hasExpires: 1, sameSite: 0
            ),
            CookieFixtureRow(
                hostKey: "other.datadoghq.com", name: "sibling_tok", plainValue: "",
                encryptedValue: try encryptChromeCookieValue("should-skip-sibling", hostKey: "other.datadoghq.com", password: password, schemaVersion: 24),
                path: "/", expiresUTC: future, isSecure: 1, isHTTPOnly: 1, hasExpires: 1, sameSite: 0
            ),
            CookieFixtureRow(
                hostKey: ".com", name: "tld_tok", plainValue: "bad",
                encryptedValue: Data(), path: "/", expiresUTC: future, isSecure: 1, isHTTPOnly: 0, hasExpires: 1, sameSite: 0
            ),
            CookieFixtureRow(
                hostKey: "app.datadoghq.com", name: "plain_cookie", plainValue: "plain-val",
                encryptedValue: Data(), path: "/", expiresUTC: future, isSecure: 0, isHTTPOnly: 0, hasExpires: 1, sameSite: 0
            )
        ])

        // v23 profile (Profile 1)
        let profile1Dir = tempRoot.appendingPathComponent("Profile 1", isDirectory: true)
        try FileManager.default.createDirectory(at: profile1Dir, withIntermediateDirectories: true)
        let v23DB = profile1Dir.appendingPathComponent("Cookies")
        try writeSyntheticChromeDB(at: v23DB, version: 23, rows: [
            CookieFixtureRow(
                hostKey: ".github.com", name: "user_session", plainValue: "",
                encryptedValue: try encryptChromeCookieValue("tok-v23-gh", hostKey: ".github.com", password: password, schemaVersion: 23),
                path: "/", expiresUTC: future, isSecure: 1, isHTTPOnly: 1, hasExpires: 1, sameSite: 1
            )
        ])

        // Local State metadata
        let localState: [String: Any] = [
            "profile": [
                "info_cache": [
                    "Default": ["name": "Work", "user_name": "scott@datadoghq.com"],
                    "Profile 1": ["name": "Personal"]
                ]
            ]
        ]
        try JSONSerialization.data(withJSONObject: localState).write(to: tempRoot.appendingPathComponent("Local State"))

        let beforeHash = SHA256.hash(data: try Data(contentsOf: v24DB))
        let reader = ChromeCookieReader(chromeDirectory: tempRoot, passwordProvider: { password })

        let profiles = reader.discoverProfiles()
        XCTAssertEqual(profiles.map(\.directory), ["Default", "Profile 1"])
        XCTAssertTrue(profiles[0].displayName.contains("Work"))
        XCTAssertTrue(profiles[0].displayName.contains("scott@datadoghq.com"))

        let result = reader.loadCookies(for: URL(string: "https://app.datadoghq.com/logs")!, profile: "Default", now: now)
        XCTAssertNil(result.statusMessage)
        let byName = Dictionary(uniqueKeysWithValues: result.cookies.map { ($0.name, $0) })
        XCTAssertEqual(Set(byName.keys), ["dd_session", "host_only", "plain_cookie"])
        XCTAssertEqual(byName["dd_session"]?.value, "tok-v24-parent")
        XCTAssertEqual(byName["dd_session"]?.isSecure, true)
        XCTAssertEqual(byName["dd_session"]?.isHTTPOnly, true)
        XCTAssertEqual(byName["dd_session"]?.sameSitePolicy, .sameSiteLax)
        XCTAssertEqual(byName["host_only"]?.value, "tok-host-only")
        XCTAssertEqual(byName["host_only"]?.path, "/dash")
        XCTAssertEqual(byName["host_only"]?.isSessionOnly, true)
        XCTAssertEqual(byName["host_only"]?.sameSitePolicy, .sameSiteStrict)
        XCTAssertEqual(byName["plain_cookie"]?.value, "plain-val")

        // Verify v23 decryption works too
        let ghResult = reader.loadCookies(for: URL(string: "https://github.com/DataDog")!, profile: "Profile 1", now: now)
        XCTAssertEqual(ghResult.cookies.count, 1)
        XCTAssertEqual(ghResult.cookies[0].name, "user_session")
        XCTAssertEqual(ghResult.cookies[0].value, "tok-v23-gh")

        // Source file untouched
        let afterHash = SHA256.hash(data: try Data(contentsOf: v24DB))
        XCTAssertEqual(beforeHash, afterHash)
    }

    func testKeychainFailureDegradesGracefully() throws {
        let defaultDir = tempRoot.appendingPathComponent("Default", isDirectory: true)
        try FileManager.default.createDirectory(at: defaultDir, withIntermediateDirectories: true)
        try writeSyntheticChromeDB(at: defaultDir.appendingPathComponent("Cookies"), version: 24, rows: [])

        let reader = ChromeCookieReader(chromeDirectory: tempRoot, passwordProvider: {
            throw ChromeCookieError.keychainDenied(errSecAuthFailed)
        })
        let result = reader.loadCookies(for: URL(string: "https://github.com")!, profile: "Default")
        XCTAssertTrue(result.cookies.isEmpty)
        XCTAssertTrue(result.statusMessage?.contains("Keychain") == true)
    }
}

@MainActor final class BrowserPanelTests: XCTestCase {
    var shell: Shell!
    var tempChrome: URL!
    var defaultsSuite: String!
    var defaults: UserDefaults!
    var chromeOpened = [URL]()

    override func setUpWithError() throws {
        tempChrome = FileManager.default.temporaryDirectory.appendingPathComponent("cc-browser-panel-chrome-\(UUID().uuidString)", isDirectory: true)
        defaultsSuite = "com.scottopell.CommandCenter.BrowserTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: defaultsSuite)!

        let defaultDir = tempChrome.appendingPathComponent("Default", isDirectory: true)
        let workDir = tempChrome.appendingPathComponent("Profile 1", isDirectory: true)
        try FileManager.default.createDirectory(at: defaultDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true)
        let password = Data("panel-test-secret".utf8)
        let future = chromeTimestamp(from: Date().addingTimeInterval(3600))
        try writeSyntheticChromeDB(at: defaultDir.appendingPathComponent("Cookies"), version: 24, rows: [
            CookieFixtureRow(
                hostKey: ".example.com", name: "session_id", plainValue: "",
                encryptedValue: try encryptChromeCookieValue("abc-123-xyz", hostKey: ".example.com", password: password, schemaVersion: 24),
                path: "/", expiresUTC: future, isSecure: 1, isHTTPOnly: 1, hasExpires: 1, sameSite: 1
            )
        ])
        try writeSyntheticChromeDB(at: workDir.appendingPathComponent("Cookies"), version: 24, rows: [])

        let reader = ChromeCookieReader(chromeDirectory: tempChrome, passwordProvider: { password })
        shell = Shell(backend: isolatedBackend(), externalOpener: { _ in true }, cookieReader: reader, defaults: defaults)
        shell.browserPanel.chromeOpener = { [weak self] url in
            self?.chromeOpened.append(url)
            return true
        }
    }

    override func tearDownWithError() throws {
        shell.closeBrowser()
        shell.cancel()
        shell.collector.flush()
        try? SDKRuntimeCache.queue.sync { try FileManager.default.removeItem(at: shell.backend.directory) }
        try? FileManager.default.removeItem(at: tempChrome)
        defaults.removePersistentDomain(forName: defaultsSuite)
        shell.window.orderOut(nil)
        shell = nil
        defaults = nil
        chromeOpened = []
    }

    func waitFor(_ condition: @escaping () -> Bool, seconds: Double = 8) async throws {
        let limit = Date().addingTimeInterval(seconds)
        while !condition() {
            if Date() > limit {
                XCTFail("Condition timed out. Status: \(shell.status.stringValue)")
                throw NSError(domain: "Timeout", code: 1)
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    func testSidePanelBridgeValidationIsolationCookiesFocusAndTeardown() async throws {
        let base = try XCTUnwrap(shell.window.contentView)
        base.layoutSubtreeIfNeeded()
        let closedContentWidth = shell.content.frame.width
        XCTAssertFalse(shell.browserOpen)
        XCTAssertTrue(shell.browserPanel.isHidden)
        XCTAssertEqual(shell.content.frame.maxY, shell.functionToolbar.frame.minY, accuracy: 1)

        // Attach an inert function view: the bridge rejects messages when no function document is attached.
        // This invocation models the epoch-1 browser SDK, whose link requests do not contain a transition token.
        let invocation = Invocation("SLOW", "")
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let functionWeb = FunctionWebView(frame: shell.content.bounds, configuration: configuration)
        shell.content.addSubview(functionWeb, positioned: .below, relativeTo: shell.overlay)
        shell.active = invocation
        shell.web = functionWeb
        let gen = invocation.id

        // While loading, openBrowser must not open the side panel.
        shell.message(["kind": "openBrowser", "id": 1, "entryId": "root", "url": "https://example.com"], generation: gen)
        XCTAssertFalse(shell.browserOpen)

        invocation.phase = .interactive

        // Disallowed schemes must be refused.
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "http://example.com", "commandcenter://app/index.html"] {
            shell.message(["kind": "openBrowser", "id": 2, "entryId": "root", "url": bad], generation: gen)
            XCTAssertFalse(shell.browserOpen, "Should refuse \(bad)")
        }

        // Valid HTTPS URL opens side panel, injects Chrome cookies into non-persistent store, and keeps content isolated.
        shell.message(["kind": "openBrowser", "id": 3, "entryId": "root", "url": "https://example.com/"], generation: gen)
        XCTAssertTrue(shell.browserOpen)
        XCTAssertFalse(shell.browserPanel.isHidden)
        base.layoutSubtreeIfNeeded()
        XCTAssertLessThan(shell.content.frame.width, closedContentWidth)
        XCTAssertEqual(shell.content.frame.maxY, shell.functionToolbar.frame.minY, accuracy: 1)

        // The function and its renderer stay attached separately from the side-panel WebView.
        XCTAssertEqual(shell.content.subviews.compactMap { $0 as? WKWebView }, [functionWeb])

        weak var weakBrowserWeb: WKWebView?
        do {
            let browserWeb = try XCTUnwrap(shell.browserPanel.webView)
            weakBrowserWeb = browserWeb
            XCTAssertFalse(browserWeb.configuration.websiteDataStore.isPersistent)

            // Wait for async cookie hydration to finish.
            try await waitFor { self.shell.browserPanel.hydratedHosts.contains("example.com") }

            let storedCookies: [HTTPCookie] = await withCheckedContinuation { continuation in
                browserWeb.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                    continuation.resume(returning: cookies)
                }
            }
            XCTAssertTrue(storedCookies.contains { $0.name == "session_id" && $0.value == "abc-123-xyz" && $0.domain == ".example.com" })

            // Verify the side-panel browser has NO CommandCenter native bridge.
            let hasBridge = try await browserWeb.evaluateJavaScript("Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.commandCenter)") as? Bool
            XCTAssertEqual(hasBridge, false)

            // Focus inside browser panel: Escape returns focus to command without closing browser or canceling function.
            shell.pauseFunction()
            XCTAssertTrue(shell.window.makeFirstResponder(browserWeb))
            XCTAssertTrue(shell.browserFocused)
            shell.escape()
            XCTAssertTrue(shell.commandFocused)
            XCTAssertTrue(shell.browserOpen)
            XCTAssertEqual(shell.active?.id, gen)
        }

        // Open in Chrome button invokes chromeOpener with current URL.
        shell.browserPanel.openInChromeButton.performClick(nil)
        XCTAssertEqual(chromeOpened, [URL(string: "https://example.com/")!])

        // Expand / side-by-side toggle switches between full-width and split layout.
        let splitBrowserWidth = shell.browserPanel.frame.width
        shell.browserPanel.expandButton.performClick(nil)
        XCTAssertTrue(shell.browserExpanded)
        XCTAssertTrue(shell.content.isHidden)
        XCTAssertEqual(shell.browserPanel.expandButton.title, "Split")
        XCTAssertEqual(shell.browserPanel.frame.width, base.bounds.width, accuracy: 1)

        shell.browserPanel.expandButton.performClick(nil)
        XCTAssertFalse(shell.browserExpanded)
        XCTAssertFalse(shell.content.isHidden)
        XCTAssertEqual(shell.browserPanel.expandButton.title, "Expand")
        XCTAssertEqual(shell.browserPanel.frame.width, splitBrowserWidth, accuracy: 1)

        // Browser stays open across Escape-cancel until × is clicked.
        shell.cancel()
        XCTAssertNil(shell.active)
        XCTAssertTrue(shell.browserOpen)
        XCTAssertNotNil(shell.browserPanel.webView)

        // Closing side panel tears down WKWebView and restores full content width.
        shell.browserPanel.closeButton.performClick(nil)
        XCTAssertFalse(shell.browserOpen)
        XCTAssertFalse(shell.browserExpanded)
        XCTAssertTrue(shell.browserPanel.isHidden)
        XCTAssertNil(shell.browserPanel.webView)
        XCTAssertTrue(shell.browserPanel.hydratedHosts.isEmpty)
        base.layoutSubtreeIfNeeded()
        XCTAssertEqual(shell.content.frame.width, closedContentWidth, accuracy: 1)
        try await waitFor { weakBrowserWeb == nil }
    }

    func testSelectedChromeProfilePersistsInUserDefaults() {
        XCTAssertEqual(shell.browserPanel.selectedProfile, "Default")
        shell.browserPanel.selectProfile("Profile 1")
        XCTAssertEqual(defaults.string(forKey: BrowserPanel.profileDefaultsKey), "Profile 1")

        let secondPanel = BrowserPanel(
            cookieReader: shell.browserPanel.cookieReader,
            externalOpener: { _ in true },
            defaults: defaults
        )
        XCTAssertEqual(secondPanel.selectedProfile, "Profile 1")
        XCTAssertEqual(secondPanel.profilePopup.selectedItem?.representedObject as? String, "Profile 1")
    }
}
