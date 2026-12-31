import XCTest
import AppKit

// Activity hides retained DOM before lower-priority prop updates necessarily commit.
// The old viewport may still lack inert, so select the framework's active identity.
let activeEntryViewportScript="Array.from(document.querySelectorAll('.entry-viewport')).find(view => view.dataset.entryId === window.commandCenterHost.diagnostics().activeEntry)"

// Rendering conformance must use real foreground frames, never a test-only readiness fallback.
@MainActor func requireForegroundWebKit(_ window:NSWindow) throws {
    #if RETAINED_NAVIGATION_PROBE
    NSApp.activate();window.makeKeyAndOrderFront(nil)
    let start=ProcessInfo.processInfo.systemUptime
    var prompted=false
    while !foregroundWebKitIsVisible(window),ProcessInfo.processInfo.systemUptime<start+20 {
        if !prompted,ProcessInfo.processInfo.systemUptime>=start+1 {
            prompted=true
            NavigationTests.probeProgress?("Waiting for focus: click the CommandCenter Navigation Probe title bar once, then hands off.")
        }
        // XCTest is inside AppKit's main loop. Dispatch events explicitly so the
        // requested title-bar click can make the window key during this wait.
        if let event=NSApp.nextEvent(matching:.any,until:Date().addingTimeInterval(0.05),inMode:.default,dequeue:true),
           event.type != .keyDown,event.type != .keyUp {
            NSApp.sendEvent(event)
        }
    }
    try checkProbeForeground(window)
    #else
    NSApp.activate(ignoringOtherApps:true);window.makeKeyAndOrderFront(nil)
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
            "Desktop focus is blocked or was lost (active=\(NSApp.isActive), key=\(window.isKeyWindow), visible=\(window.isVisible), unoccluded=\(window.occlusionState.contains(.visible))). Run from Terminal on an unlocked desktop; if prompted, click the probe window’s title bar once, then leave it in front."])
    }
}
#endif
