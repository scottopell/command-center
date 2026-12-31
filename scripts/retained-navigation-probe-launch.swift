import AppKit
import Darwin

// Exit 0: app terminated normally; 2: stopped, no app remains;
// 3: Launch Services may still own a pending launch or running app. None is a test verdict.
@main struct RetainedNavigationProbeLaunch {
    private static func diagnostic(_ text: String) {
        try? FileHandle.standardError.write(contentsOf: Data("probe launcher: \(text)\n".utf8))
    }

    private static func canonical(_ url: URL) -> URL {
        url.resolvingSymlinksInPath().standardizedFileURL
    }

    private static func isDirectory(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0 && info.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR)
    }

    @MainActor static func main() {
        // A closed runner pipe must not interrupt termination of the app.
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        let checkOnly = args.count == 4 && args[3] == "--check"
        guard (args.count == 3 || checkOnly), args[1].hasPrefix("/"), !args[2].isEmpty else {
            diagnostic("usage: retained-navigation-probe-launch /absolute/probe.app log-directory [--check]")
            exit(2)
        }
        let output = canonical(URL(fileURLWithPath: args[2], isDirectory: true))
        let scratch = output.appendingPathComponent("scratch", isDirectory: true)
        let requested = URL(fileURLWithPath: args[1], isDirectory: true).standardizedFileURL
        let appURL = scratch.appendingPathComponent(requested.lastPathComponent, isDirectory: true)
        let bundleID = "local.commandcenter.retained-navigation-probe"
        guard output.deletingLastPathComponent().path == canonical(URL(fileURLWithPath: "/private/tmp", isDirectory: true)).path,
              output.lastPathComponent.hasPrefix("cc-retained-navigation-"),
              isDirectory(output), isDirectory(scratch), requested.lastPathComponent == "RetainedNavigationProbe.app",
              canonical(requested.deletingLastPathComponent()).path == canonical(scratch).path,
              isDirectory(appURL), let bundle = Bundle(url: appURL) else {
            diagnostic("expected this run's disposable probe app under scratch: \(appURL.path)")
            exit(2)
        }
        guard bundle.bundleIdentifier == bundleID,
              bundle.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL",
              bundle.object(forInfoDictionaryKey: "LSUIElement") as? Bool == true,
              let executableURL = bundle.executableURL,
              canonical(executableURL).path == canonical(appURL).path + "/Contents/MacOS/RetainedNavigationProbe" else {
            diagnostic("invalid probe bundle metadata or executable at \(appURL.path); executable: \(bundle.executableURL?.path ?? "missing")")
            exit(2)
        }

        let inherited = ProcessInfo.processInfo.environment
        var environment = inherited.filter { ["LANG", "LC_ALL", "PATH"].contains($0.key) }
        for key in ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "TMP", "TEMP", "COMMAND_CENTER_DATA_DIR",
                    "CC_RETAINED_NAVIGATION_RESOURCES"] {
            guard let value = inherited[key], value.hasPrefix("/") else {
                diagnostic("missing absolute scratch path for \(key)")
                exit(2)
            }
            let directory = canonical(URL(fileURLWithPath: value, isDirectory: true))
            guard directory.path.hasPrefix(scratch.path + "/"), isDirectory(directory) else {
                diagnostic("\(key) must point to an existing directory inside scratch")
                exit(2)
            }
            environment[key] = value
        }

        if checkOnly { print("PASS launcher bundle and environment checks"); return }

        let configuration = NSWorkspace.OpenConfiguration()
        // The verified probe makes itself regular and activates only after approval below.
        configuration.activates = false
        configuration.createsNewApplicationInstance = true
        configuration.allowsRunningApplicationSubstitution = false
        configuration.addsToRecentItems = false
        configuration.promptsUserIfNeeded = false
        configuration.arguments = []
        configuration.environment = environment
        exit(launch(appURL, bundleID: bundleID, configuration: configuration,
                    approval: scratch.appendingPathComponent("launch-approval")))
    }

    @MainActor private static func launch(_ url: URL, bundleID: String,
                                         configuration: NSWorkspace.OpenConfiguration, approval: URL) -> Int32 {
        guard !FileManager.default.fileExists(atPath: approval.path) else {
            diagnostic("launch approval already exists")
            return 2
        }
        defer { try? FileManager.default.removeItem(at: approval) }
        var stopped = false
        func stop(_ reason: String) {
            guard !stopped else { return }
            stopped = true
            try? FileManager.default.removeItem(at: approval)
            diagnostic(reason)
        }
        let signals = [(SIGINT, "SIGINT"), (SIGTERM, "SIGTERM"), (SIGHUP, "SIGHUP")].map { number, name in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { stop("interrupted by \(name)") }
            source.resume()
            return source
        }
        defer { signals.forEach { $0.cancel() } }

        let clock = ContinuousClock()
        let launchDeadline = clock.now + .seconds(30)
        var runDeadline: ContinuousClock.Instant?
        var completion: (NSRunningApplication?, Error?)?
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
            DispatchQueue.main.async { completion = (app, error) }
        }

        var app: NSRunningApplication?
        var forceAt: ContinuousClock.Instant?
        var confirmBy: ContinuousClock.Instant?
        while true {
            let now = clock.now
            if let runDeadline, now >= runDeadline { stop("attended run timed out after seven minutes") }
            if app == nil, now >= launchDeadline { stop("Launch Services did not respond within 30 seconds") }
            if let (launched, error) = completion {
                completion = nil
                if let error { stop("launch failed: \(error.localizedDescription)") }
                guard let launched, let bundleURL = launched.bundleURL,
                      canonical(bundleURL).path == canonical(url).path, launched.bundleIdentifier == bundleID else {
                    if error == nil { diagnostic("Launch Services did not return the requested bundle; no app was stopped") }
                    return launched == nil && error != nil ? 2 : 3
                }
                app = launched
                if !stopped {
                    do {
                        try Data(String(launched.processIdentifier).utf8).write(to: approval, options: .atomic)
                        runDeadline = now + .seconds(7 * 60)
                    } catch { stop("could not authorize the probe: \(error.localizedDescription)") }
                }
            }
            if let app {
                if app.isTerminated { return stopped ? 2 : 0 }
                if let confirmBy, now >= confirmBy {
                    diagnostic("could not confirm termination of the probe app")
                    return 3
                }
                if stopped && forceAt == nil {
                    _ = app.terminate()
                    forceAt = now + .seconds(3)
                } else if let forceAt, now >= forceAt, confirmBy == nil {
                    _ = app.forceTerminate()
                    confirmBy = now + .seconds(5)
                }
            }
            // openApplication cannot be canceled. Without PID approval, a late app
            // stays in the background and exits without executing tests.
            if app == nil && stopped { return 3 }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
        }
    }
}
