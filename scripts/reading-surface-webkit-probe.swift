import AppKit
import WebKit

final class Probe: NSObject, WKNavigationDelegate {
    var loaded = false
    var failure: String?

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) { loaded = true }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failure = "Fixture navigation: \(error)"
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failure = "Fixture load: \(error)"
    }
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) { failure = "WebKit content process terminated" }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("FAIL reading surface WKWebView: \(message)\n".utf8))
    exit(1)
}

func waitFor(_ operation: String, seconds: Double, until finished: () -> Bool) {
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    while !finished() {
        guard ProcessInfo.processInfo.systemUptime < deadline else { fail("timed out \(operation)") }
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
}

// Run WebKit layout and DOM APIs, without a window, activation or a persistent web profile.
let app = NSApplication.shared
if app.activationPolicy() != .prohibited { _ = app.setActivationPolicy(.prohibited) }
guard app.activationPolicy() == .prohibited else { fail("could not prohibit app activation") }
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 600), configuration: configuration)
let probe = Probe()
view.navigationDelegate = probe

let args = CommandLine.arguments
guard args.count == 4 else { fail("expected a fixture script, SDK CSS and fixture CSS") }
let script = try String(contentsOfFile: args[1], encoding: .utf8)
let css = try args[2...].map { try String(contentsOfFile: $0, encoding: .utf8) }.joined(separator: "\n")
view.loadHTMLString("""
    <!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
    <style>\(css)</style><div id="root"></div><script>\(script)</script>
    """, baseURL: nil)
waitFor("loading the fixture", seconds: 15) { probe.loaded || probe.failure != nil }
if let failure = probe.failure { fail(failure) }

var result: Result<Any, Error>?
view.callAsyncJavaScript("return await window.runReadingSurfaceRegression()", arguments: [:], in: nil, in: .page) {
    result = $0
}
waitFor("running the fixture", seconds: 25) { result != nil || probe.failure != nil }
if let failure = probe.failure { fail(failure) }
switch result {
case .success(let value):
    guard value as? Bool == true else { fail("unexpected fixture result: \(value)") }
    print("PASS reading surface WKWebView: dense hidden ranges, paint cap, queued steps and debounce cleanup")
case .failure(let error): fail(String(describing: error))
case nil: fail("missing fixture result")
}
