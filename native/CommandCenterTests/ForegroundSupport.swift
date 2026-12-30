import XCTest
import AppKit

// Activity hides retained DOM before lower-priority prop updates necessarily commit.
// The old viewport may still lack inert, so select the framework's active identity.
let activeEntryViewportScript="Array.from(document.querySelectorAll('.entry-viewport')).find(view => view.dataset.entryId === window.commandCenterHost.diagnostics().activeEntry)"

// Rendering conformance must use real foreground frames, never a test-only readiness fallback.
@MainActor func requireForegroundWebKit(_ window:NSWindow) throws {
    NSApp.activate(ignoringOtherApps:true);window.makeKeyAndOrderFront(nil)
    #if RETAINED_NAVIGATION_PROBE
    let deadline=ProcessInfo.processInfo.systemUptime+3
    while !foregroundWebKitIsVisible(window),ProcessInfo.processInfo.systemUptime<deadline {
        RunLoop.current.run(until:Date().addingTimeInterval(0.01))
    }
    try checkProbeForeground(window)
    #else
    let deadline=Date().addingTimeInterval(1)
    while !(NSApp.isActive && window.occlusionState.contains(.visible)),Date()<deadline {
        RunLoop.current.run(until:Date().addingTimeInterval(0.01))
    }
    guard NSApp.isActive && window.occlusionState.contains(.visible) else {
        throw XCTSkip("Foreground WebKit rendering requires an unlocked desktop with the test window visible")
    }
    #endif
}

#if RETAINED_NAVIGATION_PROBE
@MainActor private func foregroundWebKitIsVisible(_ window:NSWindow)->Bool {
    NSApp.isActive && window.isKeyWindow && window.isVisible && window.occlusionState.contains(.visible)
}

@MainActor func checkProbeForeground(_ window:NSWindow) throws {
    guard foregroundWebKitIsVisible(window) else {
        throw NSError(domain:"RetainedNavigationProbe",code:1,userInfo:[NSLocalizedDescriptionKey:
            "Probe requires an unlocked desktop with its test window key and visible (active=\(NSApp.isActive), key=\(window.isKeyWindow), visible=\(window.isVisible), unoccluded=\(window.occlusionState.contains(.visible)))."])
    }
}
#endif
