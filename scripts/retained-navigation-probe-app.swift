import AppKit
import Darwin
import XCTest
@testable import CommandCenter

private let methods = [
    "testRegisteredFunctionPushBackAndCancel",
    "testRegisteredFunctionMixedDepthScrollAndLoad",
    "testRegisteredFunctionReconcilesSyntheticProvider",
    "testBrowserPanelFocusWithRetainedNavigation",
]
private let probeBundleID = "local.commandcenter.retained-navigation-probe"

private struct ProbeError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private struct ScratchLayout {
    let output: String
    let scratch: String

    init(_ environment: [String: String]) throws {
        guard let parts = Self.temporaryComponents(environment["CC_RETAINED_NAVIGATION_RESOURCES"]),
              parts.count == 3, parts[0].hasPrefix("cc-retained-navigation-"),
              parts[0] != "cc-retained-navigation-", parts[1...] == ["scratch", "Resources"] else {
            throw ProbeError("CC_RETAINED_NAVIGATION_RESOURCES must name this run's scratch/Resources directory in /private/tmp.")
        }
        output = "/private/tmp/" + parts[0]
        scratch = output + "/scratch"
        // Establish the output location without trusting a failed fixture setup or following symlinks.
        try Self.check(output, type: S_IFDIR, name: "probe output")
        try Self.check(scratch, type: S_IFDIR, name: "probe scratch")
    }

    private static func temporaryComponents(_ raw: String?) -> [String]? {
        guard let raw, let prefix = ["/private/tmp/", "/tmp/"].first(where: { raw.utf8.starts(with: $0.utf8) }) else {
            return nil
        }
        var parts = raw.utf8.dropFirst(prefix.utf8.count).split(separator: 47, omittingEmptySubsequences: false)
            .map { String(decoding: $0, as: UTF8.self) }
        if parts.last == "" { parts.removeLast() }
        guard parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." && !$0.utf8.contains(0) }) else { return nil }
        return parts
    }

    private static func check(_ path: String, type: mode_t, name: String) throws {
        var info = stat()
        guard lstat(path, &info) == 0, info.st_mode & S_IFMT == type,
              info.st_uid == geteuid() else {
            throw ProbeError("Invalid \(name): missing entry, symbolic link, wrong type, or wrong owner.")
        }
    }

    private func checkedPath(_ raw: String?, name: String, type: mode_t = S_IFDIR) throws -> String {
        guard let parts = Self.temporaryComponents(raw), parts.count > 2,
              parts[0] == (output as NSString).lastPathComponent, parts[1] == "scratch" else {
            throw ProbeError("\(name) must be inside this run's scratch directory.")
        }
        var path = scratch
        for (index, part) in parts.dropFirst(2).enumerated() {
            path += "/" + part
            try Self.check(path, type: index == parts.count - 3 ? type : S_IFDIR, name: name)
        }
        return path
    }

    func validate(_ environment: [String: String]) throws {
        let bundle = Bundle.main
        let app = try checkedPath(bundle.bundleURL.path, name: "app bundle")
        _ = try checkedPath(app + "/Contents/Info.plist", name: "app Info.plist", type: S_IFREG)
        guard (app as NSString).pathExtension == "app",
              bundle.bundleIdentifier == probeBundleID,
              bundle.object(forInfoDictionaryKey: "LSUIElement") as? Bool == true,
              bundle.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL",
              let executable = bundle.executableURL else {
            throw ProbeError("Expected the disposable \(probeBundleID) app bundle, not CommandCenter or xctest.")
        }
        let bundled = try checkedPath(executable.path, name: "bundle executable", type: S_IFREG)
        var runningPath = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let found = proc_pidpath(getpid(), &runningPath, UInt32(runningPath.count))
        guard found > 0, (bundled as NSString).deletingLastPathComponent == app + "/Contents/MacOS",
              try checkedPath(String(cString: runningPath), name: "running executable", type: S_IFREG) == bundled else {
            throw ProbeError("The running executable must be the disposable app bundle's Contents/MacOS executable.")
        }

        let home = try checkedPath(environment["HOME"], name: "HOME")
        let temporary = try checkedPath(environment["TMPDIR"], name: "TMPDIR")
        guard try checkedPath(environment["CFFIXED_USER_HOME"], name: "CFFIXED_USER_HOME") == home,
              try checkedPath(environment["TMP"], name: "TMP") == temporary,
              try checkedPath(environment["TEMP"], name: "TEMP") == temporary, home != temporary else {
            throw ProbeError("HOME/CFFIXED_USER_HOME and TMPDIR/TMP/TEMP must name separate scratch home and temp directories.")
        }
        guard try checkedPath(environment["COMMAND_CENTER_DATA_DIR"], name: "COMMAND_CENTER_DATA_DIR") == scratch + "/probe-host/data" else {
            throw ProbeError("COMMAND_CENTER_DATA_DIR must name this run's scratch/probe-host/data directory.")
        }
        _ = try RetainedNavigationProbeSetup(environment: environment)
        for method in methods { _ = try checkedPath(scratch + "/\(method)/data", name: "NavigationTests/\(method) data") }
    }
}

private struct CaseReceipt: Encodable {
    let method: String
    let executionCount: Int
    let skipCount: Int
    let failureCount: Int
    let passed: Bool

    init(method: String, run: XCTestRun?, activationIssue: String?) {
        self.method = method
        executionCount = run?.executionCount ?? 0
        skipCount = run?.skipCount ?? 0
        failureCount = run?.totalFailureCount ?? 0
        passed = executionCount == 1 && skipCount == 0 && failureCount == 0 &&
            run?.stopDate != nil && run?.hasSucceeded == true && activationIssue == nil
    }
}

private struct ProbeReceipt: Encodable {
    enum Status: String, Encodable { case passed, blocked, failed }
    let status: Status
    let cases: [CaseReceipt]
    var message: String? = nil

    func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(self)
    }
}

private func diagnostic(_ message: String) {
    try? FileHandle.standardError.write(contentsOf: Data((message + "\n").utf8))
}

private final class ProbeOutput {
    private let resultURL: URL
    private let log: FileHandle
    private let lock = NSLock()
    private var logFailed = false

    init(directory: String) throws {
        resultURL = URL(fileURLWithPath: directory + "/attended-result.json")
        let descriptor = open(directory + "/attended.log", O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw ProbeError("Could not open attended.log for append.") }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              info.st_uid == geteuid(), info.st_nlink == 1 else {
            close(descriptor)
            throw ProbeError("attended.log must be a regular file owned by this user, not a link.")
        }
        log = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    func append(_ message: String) {
        lock.withLock {
            let line = message.split(whereSeparator: \.isNewline).joined(separator: " ")
            do { try log.write(contentsOf: Data((line + "\n").utf8)) }
            catch { logFailed = true }
        }
    }

    func finish(_ receipt: ProbeReceipt) {
        append("Result: \(receipt.status.rawValue)\(receipt.message.map { ": " + $0 } ?? "")")
        let result = lock.withLock { logFailed }
            ? ProbeReceipt(status: .failed, cases: receipt.cases, message: "Could not append to attended.log.")
            : receipt
        do { try result.encoded().write(to: resultURL, options: .atomic) }
        catch {
            let message = "Could not publish attended-result.json: \(error.localizedDescription)"
            append(message)
            diagnostic(message)
        }
    }
}

private final class ProbeObserver: NSObject, XCTestObservation {
    private let log: (String) -> Void
    init(log: @escaping (String) -> Void) { self.log = log }

    func testCaseWillStart(_ testCase: XCTestCase) { log("Started \(testCase.name)") }
    func testCase(_ testCase: XCTestCase, didRecord issue: XCTIssue) {
        log("Issue \(testCase.name): \(issue.compactDescription)")
    }
    func testSuite(_ testSuite: XCTestSuite, didRecord issue: XCTIssue) {
        log("Issue \(testSuite.name): \(issue.compactDescription)")
    }
}

private struct SelectedCase {
    let method: String
    let test: XCTestCase

    @MainActor static func discover(_ testClass: XCTestCase.Type, methods: [String]) throws -> [SelectedCase] {
        let tests = testClass.defaultTestSuite.tests
        let names = [String(describing: testClass), String(reflecting: testClass), NSStringFromClass(testClass)]
        return try methods.map { method in
            let matches = tests.compactMap { $0 as? XCTestCase }.filter { test in
                type(of: test) == testClass && names.contains { test.name == "-[\($0) \(method)]" }
            }
            guard matches.count == 1, let test = matches.first else {
                throw ProbeError("Expected exactly one XCTest for \(testClass)/\(method); found \(matches.count).")
            }
            return SelectedCase(method: method, test: test)
        }
    }

    @MainActor func run(activationIssue: () -> String? = { nil }) -> CaseReceipt {
        let suite = XCTestSuite(name: method)
        test.continueAfterFailure = true
        suite.addTest(test)
        suite.run()
        return CaseReceipt(method: method, run: suite.testRun, activationIssue: activationIssue())
    }
}

// XCTest's synchronous runner pumps the run loop while waiting for async test methods.
// Start it from a run-loop block, not a main queue block or Task that owns MainActor.
@MainActor private func scheduleOnMainLoop(_ work: @escaping @MainActor () -> Void) {
    RunLoop.main.perform(inModes: [.default]) { MainActor.assumeIsolated { work() } }
}

@MainActor private final class ProbeDelegate: NSObject, NSApplicationDelegate {
    let output: ProbeOutput
    private let approval: URL
    private var watchdog: DispatchSourceTimer?
    init(output: ProbeOutput, scratch: String) {
        self.output = output
        approval = URL(fileURLWithPath: scratch + "/launch-approval")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        scheduleOnMainLoop {
            self.output.finish(self.runApprovedProbe())
            NSApplication.shared.terminate(nil)
        }
    }

    private func runApprovedProbe() -> ProbeReceipt {
        // Launch Services can complete after the Terminal runner has stopped. Stay
        // an LSUIElement agent until the helper has verified and approved this PID.
        let pid = Data(String(getpid()).utf8)
        let deadline = ContinuousClock.now + .seconds(30)
        while (try? Data(contentsOf: approval)) != pid {
            guard ContinuousClock.now < deadline else {
                return ProbeReceipt(status: .blocked, cases: [], message: "Launcher did not approve this probe process. No foreground tests ran.")
            }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        // Also stop if the helper dies or XCTest wedges the AppKit main thread.
        let approval = self.approval
        let runDeadline = ContinuousClock.now + .seconds(7 * 60)
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now(), repeating: .milliseconds(250))
        timer.setEventHandler {
            if ContinuousClock.now >= runDeadline || (try? Data(contentsOf: approval)) != pid { _exit(2) }
        }
        watchdog = timer
        timer.resume()
        let app = NSApplication.shared
        guard app.setActivationPolicy(.regular) else {
            return ProbeReceipt(status: .blocked, cases: [], message: "Could not activate the AppKit probe. Run from Terminal on an unlocked desktop.")
        }
        app.activate()
        return runTests()
    }

    private func runTests() -> ProbeReceipt {
        let observer = ProbeObserver(log: output.append)
        NavigationTests.probeProgress = output.append
        defer { NavigationTests.probeProgress = nil }
        let center = XCTestObservationCenter.shared
        center.addTestObserver(observer)
        defer { center.removeTestObserver(observer) }

        let selected: [SelectedCase]
        do { selected = try SelectedCase.discover(NavigationTests.self, methods: methods) }
        catch { return ProbeReceipt(status: .failed, cases: [], message: error.localizedDescription) }

        var cases: [CaseReceipt] = []
        defer { NavigationTests.probeCase = nil }
        for selection in selected {
            // NavigationTests.setUpWithError creates and checks a ready foreground window for each case.
            NavigationTests.probeCase = selection.method
            let receipt = selection.run { NavigationTests.probeIssue }
            cases.append(receipt)
            output.append("\(receipt.method): \(receipt.passed ? "passed" : "not passed"); " +
                "executed \(receipt.executionCount), skipped \(receipt.skipCount), failed \(receipt.failureCount)")
            let focusIssue = NavigationTests.probeIssue
            if let focusIssue, receipt.failureCount == 0 {
                return ProbeReceipt(status: .blocked, cases: cases, message: "\(selection.method): \(focusIssue)")
            }
            if !receipt.passed {
                let focusNote = focusIssue.map { "; also: " + $0 } ?? ""
                return ProbeReceipt(status: .failed, cases: cases, message: "XCTest did not pass: \(selection.method)\(focusNote)")
            }
        }
        return ProbeReceipt(status: .passed, cases: cases)
    }
}

// These tests must not create an app, window, real fixture, or files.
@MainActor final class ProbeRunnerSelfTests: XCTestCase {
    private var prepared = false
    override func setUpWithError() throws { prepared = true }

    func testAsyncPass() async throws {
        try await Task.sleep(nanoseconds: 1_000_000)
        XCTAssertTrue(prepared)
    }
    func testAsyncAssertion() async throws {
        try await Task.sleep(nanoseconds: 1_000_000)
        XCTFail("Intentional assertion: self-test must report a failure")
    }
    func testAsyncSkip() async throws { throw XCTSkip("Intentional skip: self-test must not pass a skipped case") }
}

@MainActor final class ProbeSetupSkipSelfTest: XCTestCase {
    override func setUpWithError() throws { throw XCTSkip("Intentional setup skip") }
    func testNeverRuns() async { XCTFail("Failed setup must prevent the test body") }
}

@MainActor private func runSelfTest() -> Never {
    scheduleOnMainLoop {
        do {
            let names = ["testAsyncPass", "testAsyncAssertion", "testAsyncSkip"]
            let environment = ProcessInfo.processInfo.environment
            try ScratchLayout(environment).validate(environment)
            _ = try SelectedCase.discover(NavigationTests.self, methods: methods)
            let setupSkip = try SelectedCase.discover(ProbeSetupSkipSelfTest.self, methods: ["testNeverRuns"])[0].run()
            guard setupSkip.skipCount == 1, setupSkip.failureCount == 0, !setupSkip.passed else {
                throw ProbeError("XCTest did not distinguish a setup skip from a failure.")
            }
            let selected = try SelectedCase.discover(ProbeRunnerSelfTests.self, methods: names)
            var lines: [String] = []
            let observer = ProbeObserver { lines.append($0) }
            let center = XCTestObservationCenter.shared
            center.addTestObserver(observer)
            let cases = selected.map { $0.run() }
            center.removeTestObserver(observer)
            let data = try ProbeReceipt(status: .failed, cases: cases, message: "self-test").encoded()
            guard cases.map(\.executionCount) == [1, 1, 1], cases.map(\.skipCount) == [0, 0, 1],
                  cases.map(\.failureCount) == [0, 1, 0], cases.map(\.passed) == [true, false, false],
                  lines.filter({ $0.hasPrefix("Started ") }).count == 3,
                  lines.contains(where: { $0.hasPrefix("Issue ") && $0.contains("Intentional assertion") }),
                  !CaseReceipt(method: names[0], run: selected[0].test.testRun, activationIssue: "not active").passed,
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["status"] as? String == "failed", json["message"] as? String == "self-test",
                  let rows = json["cases"] as? [[String: Any]], rows.compactMap({ $0["method"] as? String }) == names,
                  rows[0]["executionCount"] as? Int == 1, rows[1]["failureCount"] as? Int == 1,
                  rows[2]["skipCount"] as? Int == 1, rows[2]["passed"] as? Bool == false else {
                throw ProbeError("Unexpected XCTest counts or receipt: \(String(decoding: data, as: UTF8.self))")
            }
            print("PASS windowless probe self-test (real case discovery; synthetic pass, assertion, body skip and setup skip)")
            exit(0)
        } catch {
            diagnostic("Probe self-test failed: \(error.localizedDescription)")
            exit(1)
        }
    }
    RunLoop.main.run(until: Date().addingTimeInterval(15))
    diagnostic("Probe self-test did not start on the main run loop.")
    exit(1)
}

@main struct RetainedNavigationProbeApp {
    @MainActor static func main() {
        if CommandLine.arguments.dropFirst().elementsEqual(["--self-test"]) { runSelfTest() }
        guard CommandLine.arguments.count == 1 else { diagnostic("Unexpected probe arguments."); exit(2) }

        let environment = ProcessInfo.processInfo.environment
        do {
            let layout = try ScratchLayout(environment)
            let output = try ProbeOutput(directory: layout.output)
            output.append("Attended retained-navigation probe — \(Date().timeIntervalSince1970)")
            do { try layout.validate(environment) }
            catch {
                output.finish(ProbeReceipt(status: .blocked, cases: [], message: error.localizedDescription))
                exit(2)
            }
            let app = NSApplication.shared
            let delegate = ProbeDelegate(output: output, scratch: layout.scratch)
            app.delegate = delegate
            withExtendedLifetime(delegate) { app.run() }
        } catch {
            diagnostic("Probe refused before AppKit: \(error.localizedDescription)")
            exit(2)
        }
    }
}
