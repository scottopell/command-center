import XCTest
import WebKit
import AppKit
@testable import CommandCenter

final class NavigationFixtureBackend:Backend {
    var calls=0
    override func request(_ payload:[String:Any],mutation:Bool=false,completion:@escaping([String:Any])->Void) {
        rejectCall("worker request",completion:completion)
    }
    override func endpoint(_ route:String,payload:[String:Any]?=nil,mutation:Bool=false,completion:@escaping([String:Any])->Void) {
        rejectCall("backend endpoint",completion:completion)
    }
    private func rejectCall(_ kind:String,completion:([String:Any])->Void) {
        calls+=1
        #if RETAINED_NAVIGATION_PROBE
        XCTFail("The retained-navigation fixture must not make a \(kind)")
        #endif
        completion(["ok":false,"error":["code":"not_found","message":"No worker belongs to this conformance view"]])
    }
}

// Real WebKit conformance over disposable fixture data.
@MainActor final class NavigationTests: XCTestCase {
    var shell:Shell!
    var fixture:NavigationFixtureBackend!
    var context=""
    #if RETAINED_NAVIGATION_PROBE
    static var probeCase:String? { didSet { probeIssue=nil } }
    static var probeIssue:String?
    static var probeProgress:((String)->Void)?
    #endif
    override func setUpWithError() throws {
        #if RETAINED_NAVIGATION_PROBE
        var environment=ProcessInfo.processInfo.environment
        guard let name=Self.probeCase, let base=environment["COMMAND_CENTER_DATA_DIR"] else {
            throw NSError(domain:"RetainedNavigationProbe",code:3,userInfo:[NSLocalizedDescriptionKey:"Expected an isolated probe case selected by the disposable app."])
        }
        let scratch=URL(fileURLWithPath:base).deletingLastPathComponent().deletingLastPathComponent()
        environment["COMMAND_CENTER_DATA_DIR"]=scratch.appendingPathComponent(name).appendingPathComponent("data").path
        let setup=try RetainedNavigationProbeSetup(environment:environment)
        let directory=try setup.makeFixtureDirectory()
        let resources=setup.resources
        #else
        let directory=FileManager.default.temporaryDirectory.appendingPathComponent("cc-navigation-"+UUID().uuidString,isDirectory:true)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        let resources=NativeResources.application
        #endif
        fixture=NavigationFixtureBackend(directory:directory)
        let rejectClipboard:(String)->Bool={_ in Self.rejectSideEffect("clipboard write")}
        let rejectExternal:(URL)->Bool={_ in Self.rejectSideEffect("external open")}
        // The app fixture can discover profiles; give both modes a scratch path and reject credential reads.
        let reader=ChromeCookieReader(chromeDirectory:directory.appendingPathComponent("empty-chrome-fixture",isDirectory:true),passwordProvider:{
            XCTFail("Navigation fixtures do not import Chrome cookies")
            throw CocoaError(.fileNoSuchFile)
        })
        let defaults=try XCTUnwrap(UserDefaults(suiteName:"local.commandcenter.navigation."+UUID().uuidString))
        shell=Shell(resources:resources,backend:fixture,clipboardWriter:rejectClipboard,externalOpener:rejectExternal,cookieReader:reader,defaults:defaults)
        #if RETAINED_NAVIGATION_PROBE
        shell.window.title="CommandCenter Navigation Probe"
        do { try requireForegroundWebKit(shell.window) }
        catch { throw Self.focusSkip(error) }
        Self.probeProgress?("Ready: \(Self.probeCase ?? "navigation"). Leave the probe in front and hands off.")
        #else
        try requireForegroundWebKit(shell.window)
        #endif
    }
    override func tearDownWithError() throws {
        guard shell != nil else{return}
        defer {
            shell.cancel();shell.collector.flush();shell.window.orderOut(nil);shell=nil
            try? SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:fixture.directory)}
        }
        #if RETAINED_NAVIGATION_PROBE
        // Record loss at the end without masking any assertion already recorded.
        if Self.probeIssue == nil {
            do {try checkProbeForeground(shell.window)}
            catch {Self.probeIssue=error.localizedDescription}
        }
        #endif
    }
    private static func rejectSideEffect(_ kind:String)->Bool {
        #if RETAINED_NAVIGATION_PROBE
        XCTFail("The retained-navigation fixture must not make a \(kind)")
        #endif
        return false
    }
    #if RETAINED_NAVIGATION_PROBE
    private static func focusSkip(_ error:Error)->XCTSkip {
        probeIssue=error.localizedDescription
        return XCTSkip(error.localizedDescription)
    }
    #endif

    private func requireProbeForeground() throws {
        #if RETAINED_NAVIGATION_PROBE
        do {try checkProbeForeground(shell.window)}
        catch {throw Self.focusSkip(error)}
        #endif
    }

    func waitFor(_ condition:@escaping()->Bool) async throws {
        let deadline=ProcessInfo.processInfo.systemUptime+8
        while true {
            try requireProbeForeground()
            if condition(){return}
            if ProcessInfo.processInfo.systemUptime>deadline{
                #if RETAINED_NAVIGATION_PROBE
                // A stuck WebContent process must not hold up the timeout report.
                let diagnostics:String?=nil
                #else
                let diagnostics=try? await shell.web?.evaluateJavaScript("({framework:window.commandCenterHost?.diagnostics(),viewports:Array.from(document.querySelectorAll('.entry-viewport')).map(v=>({id:v.dataset.entryId,inert:v.inert,display:getComputedStyle(v).display,rects:v.getClientRects().length}))})")
                #endif
                XCTFail("Timed out \(context): native phase=\(shell.active?.phase.rawValue ?? "empty") entry=\(shell.active?.entryID ?? "empty") depth=\(shell.active?.entryDepth ?? 0) prepared=\(shell.active?.viewReady ?? false) inFlight=\(shell.active?.inFlight ?? false); status=\(shell.status.stringValue); overlay=\(shell.overlay.stringValue); framework metadata=\(String(describing:diagnostics))")
                throw NSError(domain:"NavigationTimeout",code:1)
            }
            try await Task.sleep(nanoseconds:10_000_000)
        }
    }
    func js(_ code:String) async throws->Any? {
        try requireProbeForeground()
        return try await XCTUnwrap(shell.web).evaluateJavaScript(code)
    }
    let viewport=activeEntryViewportScript
    func equalJS<T:Equatable>(_ code:String,_ expected:T) async throws {let value=try await js(code) as? T;XCTAssertEqual(value,expected)}
    func waitJS(_ code:String) async throws {
        let deadline=ProcessInfo.processInfo.systemUptime+8
        while (try await js(code) as? Bool) != true {
            if ProcessInfo.processInfo.systemUptime>deadline{XCTFail("JavaScript condition timed out \(context): \(code)");throw NSError(domain:"NavigationJSTimeout",code:1)}
            try await Task.sleep(nanoseconds:10_000_000)
        }
    }
    // REQ-NV-007/013: a real SDK push opens a separate registered document, not a local screen.
    func testRegisteredFunctionPushBackAndCancel() async throws {
        try writeJourneyCatalog()
        shell.command.stringValue="JOURNEYSOURCE";shell.execute()
        context="launch synthetic source"
        try await waitFor{self.shell.active?.phase == .interactive}
        let source=try XCTUnwrap(shell.active),sourceWeb=try XCTUnwrap(shell.web)
        _=try await js("window.sourceDraft=document.querySelector('textarea');sourceDraft.value='unsaved source text';sourceDraft.focus();void 0")
        let sourceToken=source.transitionToken
        // Use a non-loadable link; distinguish rejected UI authority from URL validation via the real reply channel.
        _=try await js("""
        (()=>{
          const host=window.commandCenterHost, reply=host.reply.bind(host);
          window.linkReplies={};
          host.reply=(id,body)=>{if(id<0)linkReplies[id]=body.error?.code??'success';else reply(id,body);};
        })()
        """)
        func requestBrowser(_ id:Int,token:String?) {
            var message:[String:Any]=["kind":"openBrowser","id":id,"entryId":source.entryID,"url":"data:text/plain,synthetic"]
            if let token=token{message["transitionToken"]=token}
            shell.message(message,generation:source.id)
        }

        context="SDK push of distinct registered target"
        _=try await js("document.querySelector('#open-target').click()")
        try await waitFor{self.shell.active?.mnemonic == "JOURNEYTARGET" && self.shell.active?.phase == .interactive}
        let target=try XCTUnwrap(shell.active),targetWeb=try XCTUnwrap(shell.web)
        XCTAssertEqual(shell.totalDepth,2);XCTAssertEqual(target.entryID,"root")
        XCTAssertFalse(sourceWeb===targetWeb);XCTAssertTrue(sourceWeb.isHidden)
        XCTAssertEqual(target.tail,journeyTail)
        #if RETAINED_NAVIGATION_PROBE
        XCTAssertFalse(sourceWeb.configuration.websiteDataStore.isPersistent)
        XCTAssertFalse(targetWeb.configuration.websiteDataStore.isPersistent)
        let advertisesBrowser=false
        #else
        let advertisesBrowser=true
        #endif
        try await equalJS("new URLSearchParams(location.search).get('openBrowser') === '1'",advertisesBrowser)
        try await equalJS("document.querySelector('#exact-tail').textContent",journeyTail)
        XCTAssertEqual(shell.command.stringValue,target.commandText)
        requestBrowser(-1,token:sourceToken) // Covered generation.

        let draft="JOURNEYOTHER NOT SUBMITTED"
        shell.focusCommand()
        let editor=try XCTUnwrap(shell.command.currentEditor() as? NSTextView)
        editor.insertText(draft,replacementRange:NSRange(location:0,length:editor.string.utf16.count))
        let selection=NSRange(location:5,length:3);editor.setSelectedRange(selection)
        sendJourneyKey("[",code:33,flags:.command)
        context="Command-[ reveals without claiming command focus"
        try await waitFor{self.shell.active === source && source.viewReady}
        XCTAssertTrue(shell.commandFocused);XCTAssertFalse(source.ownsInput)
        XCTAssertEqual(shell.command.stringValue,draft);XCTAssertEqual(editor.selectedRange(),selection)
        XCTAssertTrue(shell.web===sourceWeb);XCTAssertNil(targetWeb.superview)
        try await equalJS("document.querySelector('textarea') === window.sourceDraft && sourceDraft.value === 'unsaved source text'",true)

        shell.resumeFunction();try await waitFor{source.phase == .interactive}
        context="browser bridge rejects covered, stale, and tokenless requests after reveal"
        requestBrowser(-2,token:sourceToken)
        requestBrowser(-3,token:nil)
        requestBrowser(-4,token:source.transitionToken)
        try await waitJS("[-1,-2,-3].every(id=>linkReplies[id]==='not_current') && linkReplies[-4]==='invalid_url'")
        XCTAssertFalse(shell.browserOpen);XCTAssertNil(shell.browserPanel.webView)
        _=try await js("document.querySelector('#open-failing-target').click()")
        context="failing target retains an enabled Back"
        try await waitFor{self.shell.active?.mnemonic == "JOURNEYTARGET" && self.shell.active?.phase == .error}
        XCTAssertTrue(shell.backButton.isEnabled);XCTAssertTrue(shell.overlay.stringValue.contains("Fixture target failed"))
        shell.focusCommand();XCTAssertTrue(shell.commandFocused)
        try clickJourneyBack()
        context="native pointer Back reveals and resumes the same source"
        try await waitFor{self.shell.active === source && source.phase == .interactive}
        XCTAssertTrue(shell.web===sourceWeb);XCTAssertFalse(shell.commandFocused);XCTAssertTrue(source.ownsInput)
        try assertJourneyResponder(in:sourceWeb)
        XCTAssertEqual(shell.command.stringValue,draft);XCTAssertEqual(shell.totalDepth,1);XCTAssertFalse(shell.backButton.isEnabled)
        try await equalJS("document.activeElement === window.sourceDraft && sourceDraft.value === 'unsaved source text'",true)

        _=try await js("document.querySelector('#open-target').click()")
        context="cancel retires both documents"
        try await waitFor{self.shell.active?.mnemonic == "JOURNEYTARGET" && self.shell.active?.phase == .interactive}
        XCTAssertNotEqual(shell.active?.id,target.id)
        let currentTargetWeb=try XCTUnwrap(shell.web)
        shell.focusCommand();sendJourneyKey("\u{1b}",code:53)
        XCTAssertNil(shell.active);XCTAssertNil(shell.web);XCTAssertEqual(shell.totalDepth,0)
        XCTAssertNil(sourceWeb.superview);XCTAssertNil(currentTargetWeb.superview)
        XCTAssertEqual(source.phase,.retired);XCTAssertEqual(fixture.calls,0)
    }

    // REQ-NV-002/003/005/007/013/014: local and document Back run in the same journey.
    func testRegisteredFunctionMixedDepthScrollAndLoad() async throws {
        try writeJourneyCatalog()
        context="source root and local detail"
        shell.command.stringValue="JOURNEYSOURCE";shell.execute()
        try await waitFor{self.shell.active?.phase == .interactive}
        let source=try XCTUnwrap(shell.active),sourceWeb=try XCTUnwrap(shell.web)
        try await clickJourneyControl("#open-source-detail")
        try await waitFor{source.entryDepth==2 && source.phase == .interactive}
        let detailID=source.entryID
        let scrollTop=try await js("""
        (()=>{
          const v=\(viewport), draft=v.querySelector('#detail-draft'), row=draft.closest('[data-nav-item]');
          row.scrollIntoView({block:'center'});draft.value='source draft';draft.focus({preventScroll:true});
          window.detailDraft=draft;
          window.detailOffset=row.getBoundingClientRect().top-v.getBoundingClientRect().top;
          return v.scrollTop;
        })()
        """) as? Double
        XCTAssertGreaterThan(try XCTUnwrap(scrollTop),100)
        try await equalJS("document.activeElement === window.detailDraft",true)

        context="target root and local detail share the source's budget"
        try await clickJourneyControl("#open-detail-target")
        try await waitFor{self.shell.active?.mnemonic=="JOURNEYTARGET" && self.shell.active?.phase == .interactive}
        let target=try XCTUnwrap(shell.active),targetWeb=try XCTUnwrap(shell.web)
        XCTAssertFalse(sourceWeb===targetWeb);XCTAssertTrue(sourceWeb.isHidden)
        XCTAssertEqual(shell.totalDepth,3)
        try await equalJS("document.querySelector('#exact-tail').textContent",journeyTail)
        _=try await js("document.querySelector('#target-title').value='target draft';void 0")
        try await clickJourneyControl("#target-local")
        try await waitFor{target.entryDepth==2 && target.phase == .interactive}
        XCTAssertEqual(shell.totalDepth,4)
        let targetDetail=target.transition
        try await clickJourneyControl("#target-next-local")
        try await waitFor{self.shell.status.stringValue.contains("Navigation limit reached")}
        try await waitJS("\(viewport).querySelector('.entry-notice')?.textContent.includes('Navigation limit reached') === true")
        XCTAssertEqual(target.transition,targetDetail);XCTAssertEqual(shell.totalDepth,4)
        context="a fifth document is refused before cover"
        // Wait for this refusal separately from the identical notice left by the local push.
        _=try await js("""
        (()=>{const host=window.commandCenterHost, refuse=host.refuseEntry;
          host.refuseEntry=function(message){host.refuseEntry=refuse;refuse.call(this,message);window.documentRefusal=message;};
        })()
        """)
        try await clickJourneyControl("#target-next-document")
        try await waitJS("window.documentRefusal?.includes('Navigation limit reached') === true")
        XCTAssertTrue(shell.active===target);XCTAssertTrue(shell.web===targetWeb)
        XCTAssertEqual(target.transition,targetDetail);XCTAssertEqual(shell.totalDepth,4)

        context="Command-[ pops the target's local entry first"
        sendJourneyKey("[",code:33,flags:.command)
        try await waitFor{self.shell.active === target && target.entryID=="root" && target.phase == .interactive}
        XCTAssertTrue(shell.web===targetWeb);XCTAssertTrue(sourceWeb.isHidden);XCTAssertEqual(shell.totalDepth,3)
        try await equalJS("document.querySelector('#target-title').value","target draft")

        context="pointer Back reveals the source detail and captures input for it"
        try clickJourneyBack()
        // Back to another document installs the native capture target synchronously;
        // these edits precede any WebKit reveal callback, without a delayed fixture.
        XCTAssertTrue(shell.active===source);XCTAssertEqual(source.phase,.resolving)
        XCTAssertTrue(shell.window.firstResponder===shell.capture)
        captureJourneyText(" + loading text")
        XCTAssertEqual(source.pending.segments,[" + loading text"])
        XCTAssertEqual(target.phase,.retired);XCTAssertNil(targetWeb.superview)
        try await waitFor{source.phase == .interactive}
        XCTAssertTrue(shell.web===sourceWeb);XCTAssertEqual(source.entryID,detailID);XCTAssertEqual(shell.totalDepth,2)
        XCTAssertTrue(source.pending.isEmpty)
        try assertJourneyResponder(in:sourceWeb)
        try await equalJS("document.activeElement === window.detailDraft && detailDraft.value === 'source draft + loading text'",true)
        try await equalJS("\(viewport).querySelector('[data-initial-focus]').value","")
        let returnOffset=try await js("detailDraft.closest('[data-nav-item]').getBoundingClientRect().top-(\(viewport)).getBoundingClientRect().top-window.detailOffset") as? Double
        XCTAssertLessThan(abs(try XCTUnwrap(returnOffset)),4)

        context="invalid submission preserves the journey; a valid submission retires a still-loading target"
        try await clickJourneyControl("#open-loading-target")
        try await waitFor{self.shell.active?.mnemonic=="JOURNEYTARGET" && self.shell.active?.phase == .resolving}
        let departing=try XCTUnwrap(shell.active),departingWeb=try XCTUnwrap(shell.web)
        XCTAssertTrue(shell.window.firstResponder===shell.capture)
        captureJourneyText("discard this target-only edit")
        XCTAssertEqual(departing.pending.segments,["discard this target-only edit"])
        let staleReady:[String:Any]=["kind":"viewReady","entryId":departing.entryID,"transitionToken":departing.transitionToken]
        shell.focusCommand();shell.command.stringValue="NOJOURNEYFUNCTION";shell.execute()
        XCTAssertTrue(shell.active===departing);XCTAssertTrue(shell.web===departingWeb)
        XCTAssertTrue(shell.covered.first?.invocation===source);XCTAssertTrue(shell.covered.first?.view===sourceWeb)
        XCTAssertEqual(shell.totalDepth,3);XCTAssertTrue(shell.commandFocused)
        XCTAssertTrue(shell.commandError?.contains("UNKNOWN FUNCTION: NOJOURNEYFUNCTION")==true)

        shell.command.stringValue="JOURNEYTARGET FRESH";shell.execute()
        let fresh=try XCTUnwrap(shell.active),freshWeb=try XCTUnwrap(shell.web)
        XCTAssertFalse(fresh===departing);XCTAssertFalse(freshWeb===departingWeb)
        XCTAssertEqual(shell.totalDepth,1);XCTAssertTrue(shell.covered.isEmpty);XCTAssertNil(shell.commandError)
        XCTAssertEqual(source.phase,.retired);XCTAssertEqual(departing.phase,.retired)
        XCTAssertNil(sourceWeb.superview);XCTAssertNil(departingWeb.superview)
        XCTAssertEqual(fresh.phase,.resolving);XCTAssertTrue(shell.window.firstResponder===shell.capture)
        XCTAssertTrue(departing.pending.isEmpty)
        // Inject an exact old-generation message before the fresh WebView has had a chance to paint.
        shell.message(staleReady,generation:departing.id)
        XCTAssertFalse(fresh.viewReady);XCTAssertEqual(fresh.phase,.resolving)
        XCTAssertTrue(shell.window.firstResponder===shell.capture)
        captureJourneyText("fresh title");sendJourneyKey("\t",code:48);captureJourneyText("fresh body")
        XCTAssertEqual(fresh.pending.segments,["fresh title","fresh body"])
        try await waitFor{fresh.phase == .interactive}
        try await equalJS("document.querySelector('#exact-tail').textContent","FRESH")
        try await equalJS("document.querySelector('#target-title').value","fresh title")
        try await equalJS("document.querySelector('#target-body').value","fresh body")
        XCTAssertTrue(fresh.pending.isEmpty);XCTAssertFalse(shell.backButton.isEnabled);XCTAssertEqual(fixture.calls,0)
    }

    // REQ-NV-014/PK-008: atomically publish synthetic provider revisions, then let the native host observe them.
    func testRegisteredFunctionReconcilesSyntheticProvider() async throws {
        try writeJourneyCatalog()
        context="source and target on installed synthetic revisions"
        shell.command.stringValue="JOURNEYSOURCE ORIGINAL TAIL";shell.execute()
        try await waitFor{self.shell.active?.phase == .interactive}
        let source=try XCTUnwrap(shell.active),sourceWeb=try XCTUnwrap(shell.web)
        _=try await js("document.querySelector('textarea').value='old source draft';void 0")
        try await clickJourneyControl("#open-target")
        try await waitFor{self.shell.active?.mnemonic=="JOURNEYTARGET" && self.shell.active?.phase == .interactive}
        let target=try XCTUnwrap(shell.active),targetWeb=try XCTUnwrap(shell.web)
        _=try await js("document.querySelector('#target-title').value='old target draft';void 0")
        let draft="JOURNEYOTHER EDITED"
        let editor=try editJourneyCommand(draft)
        let selection=NSRange(location:2,length:4);editor.setSelectedRange(selection)

        context="unrelated provider change preserves generations, draft and focus"
        try writeJourneyCatalog(unrelatedRevision:"v2");shell.reloadCatalog()
        XCTAssertEqual(shell.availableTarget("JOURNEYOTHER")?.revision,"v2")
        XCTAssertTrue(shell.active===target);XCTAssertTrue(shell.web===targetWeb)
        XCTAssertTrue(shell.covered.first?.invocation===source);XCTAssertTrue(shell.covered.first?.view===sourceWeb)
        XCTAssertTrue(sourceWeb.isHidden);XCTAssertEqual(shell.totalDepth,2)
        XCTAssertTrue(shell.commandFocused);XCTAssertEqual(shell.command.stringValue,draft);XCTAssertEqual(editor.selectedRange(),selection)
        try await equalJS("document.querySelector('#target-title').value","old target draft")

        context="active provider revision change restarts only the original source"
        try writeJourneyCatalog(targetRevision:"v2",unrelatedRevision:"v2");shell.reloadCatalog()
        let restarted=try XCTUnwrap(shell.active),restartedWeb=try XCTUnwrap(shell.web)
        XCTAssertFalse(restarted===source);XCTAssertFalse(restartedWeb===sourceWeb)
        XCTAssertEqual(restarted.mnemonic,"JOURNEYSOURCE");XCTAssertEqual(restarted.commandText,"JOURNEYSOURCE");XCTAssertEqual(restarted.tail,"")
        XCTAssertEqual(shell.availableTarget("JOURNEYTARGET")?.revision,"v2");XCTAssertEqual(target.contracts["JOURNEYTARGET"]?.revision,"v1")
        XCTAssertTrue(shell.covered.isEmpty);XCTAssertEqual(shell.totalDepth,1);XCTAssertFalse(shell.backButton.isEnabled)
        XCTAssertEqual(source.phase,.retired);XCTAssertEqual(target.phase,.retired);XCTAssertNil(sourceWeb.superview);XCTAssertNil(targetWeb.superview)
        XCTAssertTrue(shell.transientNotice.stringValue.contains("history cleared; restarted JOURNEYSOURCE"))
        try await waitFor{restarted.viewReady}
        XCTAssertTrue(shell.commandFocused);XCTAssertFalse(restarted.ownsInput)
        XCTAssertEqual(shell.command.stringValue,draft);XCTAssertEqual(editor.selectedRange(),selection)
        try await equalJS("document.querySelector('#source-tail').textContent","")
        try await equalJS("document.querySelector('textarea').value","")

        context="removing the covered source returns to command without restarting another provider"
        shell.resumeFunction();try await waitFor{restarted.phase == .interactive}
        try await clickJourneyControl("#open-target")
        try await waitFor{self.shell.active?.mnemonic=="JOURNEYTARGET" && self.shell.active?.phase == .interactive}
        let newTarget=try XCTUnwrap(shell.active),newTargetWeb=try XCTUnwrap(shell.web)
        XCTAssertEqual(newTarget.contracts["JOURNEYTARGET"]?.revision,"v2")
        let newEditor=try editJourneyCommand(draft);newEditor.setSelectedRange(selection)
        try writeJourneyCatalog(sourceRevision:nil,targetRevision:"v2",unrelatedRevision:"v2");shell.reloadCatalog()
        XCTAssertNil(shell.active);XCTAssertNil(shell.web);XCTAssertEqual(shell.totalDepth,0)
        XCTAssertEqual(restarted.phase,.retired);XCTAssertEqual(newTarget.phase,.retired)
        XCTAssertNil(restartedWeb.superview);XCTAssertNil(newTargetWeb.superview)
        XCTAssertTrue(shell.transientNotice.stringValue.contains("history cleared"))
        XCTAssertTrue(shell.commandFocused);XCTAssertEqual(shell.command.stringValue,draft);XCTAssertEqual(newEditor.selectedRange(),selection)
        XCTAssertEqual(fixture.calls,0)
    }

    #if RETAINED_NAVIGATION_PROBE
    func testBrowserPanelFocusWithRetainedNavigation() async throws {
        try writeJourneyCatalog()
        shell.command.stringValue="JOURNEYSOURCE";shell.execute()
        context="launch source for inert panel interaction"
        try await waitFor{self.shell.active?.phase == .interactive}
        let source=try XCTUnwrap(shell.active),sourceWeb=try XCTUnwrap(shell.web)

        func pushTarget() async throws -> Invocation {
            _=try await js("document.querySelector('#open-target').click()")
            try await waitFor{self.shell.active?.mnemonic == "JOURNEYTARGET" && self.shell.active?.phase == .interactive}
            XCTAssertEqual(shell.totalDepth,2)
            return try XCTUnwrap(shell.active)
        }
        let target=try await pushTarget()
        context="direct browser URL is refused even with current authority"
        _=try await js("""
        (()=>{
          const host=window.commandCenterHost, reply=host.reply.bind(host);
          host.reply=(id,body)=>{if(id===-1)window.directBrowserResult=body.error?.code??'success';else reply(id,body);};
        })()
        """)
        shell.message(["kind":"openBrowser","id":-1,"entryId":target.entryID,"transitionToken":target.transitionToken,
                       "url":"https://example.invalid/probe-must-not-open"],generation:target.id)
        try await waitJS("window.directBrowserResult === 'unavailable'")
        XCTAssertFalse(shell.browserOpen);XCTAssertNil(shell.browserPanel.webView)

        context="inert page loads in the real split panel"
        let base=try XCTUnwrap(shell.window.contentView),panel=shell.browserPanel
        base.layoutSubtreeIfNeeded()
        let fullWidth=shell.content.frame.width
        shell.openProbeBrowserPanel()
        let panelWeb=try XCTUnwrap(panel.webView)
        try await waitFor{panelWeb.title == "Inert browser fixture" && !panelWeb.isLoading}
        XCTAssertFalse(panelWeb.configuration.websiteDataStore.isPersistent)
        func assertSplit() {
            XCTAssertTrue(shell.browserOpen);XCTAssertFalse(shell.browserExpanded)
            XCTAssertFalse(panel.isHidden);XCTAssertFalse(shell.browserDivider.isHidden);XCTAssertFalse(shell.content.isHidden)
            XCTAssertLessThan(shell.content.frame.width,fullWidth)
            XCTAssertEqual(shell.content.frame.maxX,shell.browserDivider.frame.minX,accuracy:1)
            XCTAssertEqual(shell.browserDivider.frame.maxX,panel.frame.minX,accuracy:1)
        }
        func expandAndFocusPanel() throws {
            try requireProbeForeground()
            let panelWeb=try XCTUnwrap(panel.webView)
            panel.expandButton.performClick(nil)
            XCTAssertTrue(shell.browserExpanded);XCTAssertTrue(shell.content.isHidden);XCTAssertTrue(shell.browserDivider.isHidden)
            XCTAssertEqual(panel.frame.width,base.bounds.width,accuracy:1)
            XCTAssertTrue(shell.window.makeFirstResponder(panelWeb))
            try assertJourneyResponder(in:panelWeb)
            XCTAssertTrue(shell.browserFocused);XCTAssertFalse(shell.commandFocused)
        }
        assertSplit()
        try expandAndFocusPanel()

        context="browser owns Command-[ and first Escape preserves retained depth"
        XCTAssertFalse(panelWeb.canGoBack);XCTAssertTrue(shell.canGoBack)
        sendJourneyKey("[",code:33,flags:.command)
        XCTAssertTrue(shell.browserFocused);XCTAssertTrue(shell.active === target);XCTAssertEqual(shell.totalDepth,2)
        sendJourneyKey("\u{1b}",code:53)
        XCTAssertTrue(shell.commandFocused);XCTAssertFalse(shell.browserFocused)
        XCTAssertTrue(shell.active === target);XCTAssertEqual(shell.totalDepth,2);XCTAssertTrue(shell.browserExpanded)

        context="command-owned Back reveals source without taking command focus"
        sendJourneyKey("[",code:33,flags:.command)
        // The native pop is immediate. Wait for WebKit only after the function is visible again.
        XCTAssertTrue(shell.active === source)
        XCTAssertTrue(shell.commandFocused);XCTAssertFalse(source.ownsInput);XCTAssertEqual(shell.totalDepth,1)
        XCTAssertTrue(shell.browserExpanded);XCTAssertTrue(shell.web === sourceWeb)
        shell.resumeFunction()
        try await waitFor{source.phase == .interactive}
        assertSplit()

        context="function toolbar Back from browser focus collapses and returns function input"
        _=try await pushTarget()
        try expandAndFocusPanel()
        try clickJourneyBack()
        try await waitFor{self.shell.active === source && source.phase == .interactive}
        XCTAssertTrue(shell.web === sourceWeb);XCTAssertTrue(source.ownsInput);XCTAssertEqual(shell.totalDepth,1)
        try assertJourneyResponder(in:sourceWeb)
        XCTAssertFalse(shell.browserFocused);assertSplit()

        context="closing the panel detaches its WebKit view and restores full-width function"
        panel.closeButton.performClick(nil)
        XCTAssertFalse(shell.browserOpen);XCTAssertTrue(panel.isHidden);XCTAssertTrue(shell.browserDivider.isHidden)
        XCTAssertNil(panel.webView);XCTAssertNil(panelWeb.superview);XCTAssertNil(panelWeb.navigationDelegate);XCTAssertNil(panelWeb.uiDelegate)
        XCTAssertEqual(shell.content.frame.width,fullWidth,accuracy:1)
        XCTAssertTrue(shell.web === sourceWeb);XCTAssertEqual(shell.totalDepth,1);XCTAssertEqual(fixture.calls,0)
        try assertJourneyResponder(in:sourceWeb)

        context="a provider restart that takes input must reveal the function beside the panel"
        shell.openProbeBrowserPanel()
        let reopened=try XCTUnwrap(panel.webView)
        try await waitFor{reopened.title == "Inert browser fixture" && !reopened.isLoading}
        try expandAndFocusPanel()
        try writeJourneyCatalog(sourceRevision:"v2");shell.reloadCatalog()
        let restarted=try XCTUnwrap(shell.active),restartedWeb=try XCTUnwrap(shell.web)
        XCTAssertFalse(restarted === source);XCTAssertTrue(restarted.ownsInput)
        XCTAssertEqual(shell.availableTarget("JOURNEYSOURCE")?.revision,"v2")
        assertSplit()
        try await waitFor{restarted.phase == .interactive}
        try assertJourneyResponder(in:restartedWeb)
        XCTAssertEqual(fixture.calls,0)
    }
    #endif

    #if !RETAINED_NAVIGATION_PROBE
    private func launch() async throws {shell.command.stringValue="SLOW 0 NAV";shell.execute();try await waitFor{self.shell.active?.phase == .interactive}}

    func testBackRetainsFieldsDefersFocusAndDiscardsChildInput() async throws {
        try await launch();XCTAssertFalse(shell.backButton.isEnabled)
        shell.goBack(pointerResume:false);XCTAssertEqual(shell.active?.entryID,"root")
        _=try await js("\(viewport).querySelector('[name=title]').value='retained parent';\(viewport).querySelector('[name=body]').focus();\(viewport).querySelector('[data-slow-push]').click()")
        try await waitFor({self.shell.active?.entryDepth==2});XCTAssertTrue(shell.backButton.isEnabled)
        shell.append("child title");shell.tab();shell.append("child body")
        try await waitFor({self.shell.active?.phase == .interactive})
        try await equalJS("\(viewport).querySelector('[name=title]').value","child title")
        try await equalJS("\(viewport).querySelector('[name=body]').value","child body")
        shell.escape();shell.command.stringValue="HOST NOT SUBMITTED"
        let back=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:.command,timestamp:0,
                                 windowNumber:shell.window.windowNumber,context:nil,characters:"[",
                                 charactersIgnoringModifiers:"[",isARepeat:false,keyCode:33)!
        NSApp.sendEvent(back)
        try await waitFor({self.shell.active?.entryID=="root" && self.shell.active?.viewReady==true})
        XCTAssertTrue(shell.commandFocused);XCTAssertEqual(shell.command.stringValue,"HOST NOT SUBMITTED")
        XCTAssertFalse(shell.active!.ownsInput);XCTAssertNotEqual(shell.active?.phase,.interactive)
        try await equalJS("\(viewport).querySelector('[name=title]').value","retained parent")
        shell.resumeFunction();try await waitFor({self.shell.active?.phase == .interactive})
        try await equalJS("document.activeElement.name","body")
        _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
        try await waitFor({self.shell.active?.entryDepth==2})
        shell.append("discarded child draft");shell.goBack(pointerResume:true)
        try await waitFor({self.shell.active?.entryID=="root" && self.shell.active?.phase == .interactive})
        XCTAssertTrue(shell.active!.pending.isEmpty)
        try await equalJS("\(viewport).querySelector('[name=title]').value","retained parent")
        try await Task.sleep(nanoseconds:600_000_000)
        XCTAssertEqual(shell.active?.entryID,"root");XCTAssertEqual(shell.active?.phase,.interactive)
    }

    func testFailureBackPointerResumeReplaceAndHistoryCeiling() async throws {
        try await launch()
        _=try await js("\(viewport).querySelector('[data-slow-fail]').click()")
        try await waitFor({self.shell.active?.phase == .error})
        XCTAssertTrue(shell.backButton.isEnabled);XCTAssertFalse(shell.overlay.isHidden)
        shell.escape();shell.command.stringValue="COMMAND DRAFT"
        shell.pointerBack()
        try await waitFor({self.shell.active?.entryDepth==1 && self.shell.active?.phase == .interactive})
        XCTAssertFalse(shell.commandFocused);XCTAssertEqual(shell.command.stringValue,"COMMAND DRAFT")
        for depth in 2...4 {
            _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
            try await waitFor({self.shell.active?.entryDepth==depth && self.shell.active?.phase == .interactive})
        }
        let ceilingID=shell.active!.entryID
        _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
        try await Task.sleep(nanoseconds:100_000_000)
        XCTAssertEqual(shell.active?.entryDepth,4);XCTAssertEqual(shell.active?.entryID,ceilingID)
        XCTAssertTrue(shell.status.stringValue.contains("limit"))
        for depth in stride(from:3,through:1,by:-1) {shell.pointerBack();try await waitFor({self.shell.active?.entryDepth==depth && self.shell.active?.phase == .interactive})}
        _=try await js("\(viewport).querySelector('[data-slow-replace]').click()")
        try await waitFor({self.shell.active?.entryID != "root" && self.shell.active?.phase == .interactive})
        XCTAssertEqual(shell.active?.entryDepth,1);XCTAssertFalse(shell.backButton.isEnabled)
    }

    func testPrimaryViewportAnchorAndFocusedRowReturnInWebKit() async throws {
        try await launch()
        _=try await js("const v=\(viewport),row=v.querySelector('[data-slow-row=\"12\"]');row.scrollIntoView({block:'center'});row.focus({preventScroll:true});window.savedNavigationOffset=row.getBoundingClientRect().top-v.getBoundingClientRect().top;row.click()")
        try await waitFor({self.shell.active?.entryDepth==2 && self.shell.active?.phase == .interactive})
        shell.pointerBack()
        try await waitFor({self.shell.active?.entryDepth==1 && self.shell.active?.phase == .interactive})
        try await equalJS("document.activeElement.getAttribute('data-slow-row')","12")
        let offset=try await js("\(viewport).querySelector('[data-slow-row=\"12\"]').getBoundingClientRect().top-\(viewport).getBoundingClientRect().top-window.savedNavigationOffset") as? Double
        XCTAssertNotNil(offset);XCTAssertLessThan(abs(offset ?? 1000),4)
    }



    func testRetainedActivitySuspendsAndResumesOrdinaryEffects() async throws {
        try await launch()
        try await waitJS("\(viewport).querySelector('[data-slow-probe]').getAttribute('data-slow-setups')==='1'")
        _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
        try await waitFor({self.shell.active?.entryDepth==2 && self.shell.active?.phase == .interactive})
        try await equalJS("document.querySelector('[data-entry-id=root] [data-slow-probe]').getAttribute('data-slow-cleanups')","1")
        try await equalJS("\(viewport).querySelector('[data-slow-probe]').getAttribute('data-slow-setups')","1")
        // This test-only reference permits observing cleanup after DOM removal;
        // delete it immediately after inspection, before testing framework release.
        _=try await js("window.slowCleanupProbe=\(viewport).querySelector('[data-slow-probe]');void 0")
        shell.pointerBack();try await waitFor({self.shell.active?.entryDepth==1 && self.shell.active?.phase == .interactive})
        try await equalJS("\(viewport).querySelector('[data-slow-probe]').getAttribute('data-slow-setups')","2")
        try await equalJS("(()=>{const count=window.slowCleanupProbe.getAttribute('data-slow-cleanups');delete window.slowCleanupProbe;return count})()","1")
        try await equalJS("document.querySelectorAll('.entry-viewport').length",1)
    }

    // REQ-NV-004/006/009: a retained hidden tree's props can lag its display:none.
    func testNavigationTargetsActiveEntryWhenHiddenParentAttributesLag() async throws {
        try await launch()
        _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
        try await waitFor{self.shell.active?.entryDepth==2 && self.shell.active?.phase == .interactive}
        // Recreate the allowed intermediate DOM state deterministically instead of
        // depending on React's low-priority hidden render losing a timing race.
        let expected=shell.active!.entryID
        // One page task keeps the deliberately stale attribute stable throughout the observation.
        let observed=try await js("""
        (()=>{
          const parent=document.querySelector('[data-entry-id=root]');parent.removeAttribute('inert');
          const observed={legacyTarget:document.querySelector('.entry-viewport:not([inert])').dataset.entryId,
            hiddenRects:parent.getClientRects().length,activeTarget:\(viewport).dataset.entryId};
          parent.querySelector('[data-slow-push]').click();
          observed.depthAfterHiddenClick=window.commandCenterHost.diagnostics().depth;
          \(viewport).querySelector('[data-slow-push]').click();return observed;
        })()
        """) as? [String:Any]
        XCTAssertEqual(observed?["legacyTarget"] as? String,"root")
        XCTAssertEqual(observed?["hiddenRects"] as? Int,0)
        XCTAssertEqual(observed?["activeTarget"] as? String,expected)
        XCTAssertEqual(observed?["depthAfterHiddenClick"] as? Int,2) // Covered views have no authority.
        try await waitFor{self.shell.active?.entryDepth==3 && self.shell.active?.phase == .interactive}
    }

    func testTwoHundredPushPopTransitionsAndRepeatedCancelRelease() async throws {
        try await launch()
        for cycle in 0..<200 {
            context="soak cycle \(cycle) push"
            _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
            try await waitFor({self.shell.active?.entryDepth==2})
            context="soak cycle \(cycle) Back"
            shell.pointerBack();try await waitFor({self.shell.active?.entryDepth==1 && self.shell.active?.phase == .interactive})
            XCTAssertEqual(shell.active?.entryStack,["root"])
            if cycle % 25 == 24 {
                try await equalJS("window.commandCenterHost.diagnostics().depth",1)
                try await equalJS("window.commandCenterHost.diagnostics().deliveryWaiters",0)
                for depth in 2...4 {
                    context="soak cycle \(cycle) max-depth \(depth)"
                    _=try await js("\(viewport).querySelector('[data-slow-push]').click()")
                    try await waitFor({self.shell.active?.entryDepth==depth && self.shell.active?.phase == .interactive})
                }
                try await equalJS("window.commandCenterHost.diagnostics().depth",4)
                weak var oldWeb=shell.web
                context="soak cycle \(cycle) cancel at depth4"
                shell.cancel();try await waitFor({oldWeb==nil})
                XCTAssertEqual(shell.content.subviews.filter{$0 is WKWebView}.count,0)
                if cycle<199{try await launch()}
            }
        }
        XCTAssertNil(shell.active);XCTAssertNil(shell.web)
    }

    #endif

    private func clickJourneyControl(_ selector:String) async throws {
        _=try await js("\(viewport).querySelector('\(selector)').click()")
    }

    private func captureJourneyText(_ text:String) {
        shell.capture.insertText(text,replacementRange:NSRange(location:NSNotFound,length:0))
    }

    private func editJourneyCommand(_ text:String) throws -> NSTextView {
        shell.focusCommand()
        let editor=try XCTUnwrap(shell.command.currentEditor() as? NSTextView)
        editor.insertText(text,replacementRange:NSRange(location:0,length:editor.string.utf16.count))
        return editor
    }

    private func assertJourneyResponder(in view:WKWebView) throws {
        let responder=try XCTUnwrap(shell.window.firstResponder as? NSView)
        XCTAssertTrue(responder.isDescendant(of:view),"AppKit must return input to the restored WebKit document")
    }

    private func sendJourneyKey(_ characters:String,code:UInt16,flags:NSEvent.ModifierFlags=[]) {
        let event=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,
                                   windowNumber:shell.window.windowNumber,context:nil,characters:characters,
                                   charactersIgnoringModifiers:characters,isARepeat:false,keyCode:code)!
        NSApp.sendEvent(event)
    }

    private func clickJourneyBack() throws {
        try requireProbeForeground()
        shell.window.contentView?.layoutSubtreeIfNeeded()
        let button=shell.backButton,bounds=button.bounds
        let point=button.convert(NSPoint(x:bounds.midX,y:bounds.midY),to:nil)
        XCTAssertTrue(button.isEnabled);XCTAssertFalse(button.isHiddenOrHasHiddenAncestor)
        func event(_ type:NSEvent.EventType) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with:type,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,
                                          windowNumber:shell.window.windowNumber,context:nil,eventNumber:0,clickCount:1,pressure:1))
        }
        // If the local monitor misses, normal NSButton tracking can still consume the paired up.
        NSApp.postEvent(try event(.leftMouseUp),atStart:true)
        NSApp.sendEvent(try event(.leftMouseDown))
    }

    private let journeyTail="  MiXeD + Ω & %2B  "

    private func writeJourneyCatalog(sourceRevision:String?="v1",targetRevision:String="v1",unrelatedRevision:String="v1") throws {
        let packs=fixture.directory.appendingPathComponent("packs")
        let runtime=shell.resources.runtime.manifest
        let tail=String(decoding:try JSONEncoder().encode(journeyTail),as:UTF8.self)
        // Test-only pack output, served through the normal asset handler and bundled SDK import map.
        let html="""
        <!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src commandcenter:; style-src commandcenter: 'unsafe-inline'">
        <!-- COMMAND_CENTER_RUNTIME --></head><body><div id="root"></div><script type="module" src="app.js"></script></body></html>
        """
        let source="""
        function prepare({tail}){ return {tail}; }
        function View({tail}){
          const {pushFunction}=useFunctionNavigation(), navigation=useNavigation(screens);
          return h('main',null,h('input',{'data-initial-focus':true,'aria-label':'Initial field'}),
            h('textarea',{'aria-label':'Draft restored by Back'}),h('output',{id:'source-tail'},tail),
            h('button',{id:'open-source-detail',onClick:()=>navigation.push('detail',{})},'Open source detail'),
            h('button',{id:'open-target',onClick:()=>pushFunction('JOURNEYTARGET',{tail:\(tail)})},'Open target'),
            h('button',{id:'open-failing-target',onClick:()=>pushFunction('JOURNEYTARGET',{tail:'FAIL'})},'Open failing target'));
        }
        function Detail(){
          const {pushFunction}=useFunctionNavigation();
          return h('main',null,h('input',{'data-initial-focus':true,'aria-label':'Detail initial field'}),
            h('div',{style:{height:1200}}),
            h('div',{'data-nav-item':'source-detail-draft'},
              h('button',{id:'open-detail-target',onClick:()=>pushFunction('JOURNEYTARGET',{tail:\(tail)})},'Open target'),
              h('textarea',{id:'detail-draft','aria-label':'Detail draft'}),
              h('button',{id:'open-loading-target',onClick:()=>pushFunction('JOURNEYTARGET',{tail:'HOLD'})},'Open held target')),
            h('div',{style:{height:1200}}));
        }
        const screens={detail:{params:z.object({}),View:Detail}};
        """
        let target="""
        function prepare({tail}){
          if(tail==='FAIL')throw new Error('Fixture target failed');
          return {tail};
        }
        function View({tail}){
          const navigation=useNavigation(screens);
          return h('main',null,h('output',{id:'exact-tail'},tail),
            h('input',{id:'target-title','data-initial-focus':true,'aria-label':'Target title'}),
            h('textarea',{id:'target-body','aria-label':'Target body'}),
            h('button',{id:'target-local',onClick:()=>navigation.push('detail',{})},'Open target detail'));
        }
        function Detail(){
          const navigation=useNavigation(screens), {pushFunction}=useFunctionNavigation();
          return h('main',null,h('input',{'data-initial-focus':true,'aria-label':'Target detail initial field'}),
            h('button',{id:'target-next-local',onClick:()=>navigation.push('detail',{})},'Open another local detail'),
            h('button',{id:'target-next-document',onClick:()=>pushFunction('JOURNEYOTHER')},'Open another function'));
        }
        const screens={detail:{params:z.object({}),View:Detail}};
        """
        let unrelated="""
        function prepare(){ return {}; }
        function View(){return h('input',{'data-initial-focus':true});}
        const screens={};
        """
        let providers:[(String,String,String?,String)]=[
            ("JOURNEYSOURCE","source",sourceRevision,source),
            ("JOURNEYTARGET","target",targetRevision,target),
            ("JOURNEYOTHER","unrelated",unrelatedRevision,unrelated)
        ]
        let commands:[[String:Any]]=try providers.compactMap { mnemonic,id,revision,body in
            guard let revision=revision else{return nil}
            let packID="fixture.journey-\(id)",directory=packs.appendingPathComponent("builds/\(id)/\(revision)/web")
            let page=directory.appendingPathComponent("index.html")
            if !FileManager.default.fileExists(atPath:page.path) {
                try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
                let script="""
                import {mount,useFunctionNavigation,useNavigation} from '@command-center/runtime/sdk';
                import {createElement as h} from '@command-center/runtime/react';
                import {z} from '@command-center/runtime/zod';
                \(body)
                const commandTail=new URLSearchParams(location.search).get('tail') || '';
                // Hold only this fixture's destination before it can send viewReady.
                if (commandTail==='HOLD') await new Promise(()=>{});
                mount({mnemonic:'\(mnemonic)',title:'Journey \(id)',prepare,View,screens},commandTail);
                """
                try script.write(to:directory.appendingPathComponent("app.js"),atomically:true,encoding:.utf8)
                try html.write(to:page,atomically:true,encoding:.utf8)
            }
            return ["mnemonic":mnemonic,"title":"Journey \(id)","id":id,"packId":packID,"revision":revision,
                    "apiEpoch":runtime.apiEpoch,"webDirectory":directory.path]
        }
        try JSONSerialization.data(withJSONObject:["commands":commands,"localSourceOrigins":[],"apiEpoch":runtime.apiEpoch])
            .write(to:packs.appendingPathComponent("catalog.json"),options:.atomic)
    }

    #if !RETAINED_NAVIGATION_PROBE
    func testContentPolicyBlocksDirectNetworkFramesAndResources() async throws {
        try await launch()
        _=try await js("""
        window.policyChecks={fetch:false,xhr:false,websocket:false,directives:[]};
        document.addEventListener('securitypolicyviolation',e=>window.policyChecks.directives.push(e.violatedDirective));
        fetch('https://example.invalid/cc-policy').then(()=>{},()=>{window.policyChecks.fetch=true});
        const request=new XMLHttpRequest();request.open('GET','https://example.invalid/cc-policy');request.onerror=()=>{window.policyChecks.xhr=true};try{request.send()}catch{window.policyChecks.xhr=true}
        try{const socket=new WebSocket('wss://example.invalid/cc-policy');socket.onerror=()=>{window.policyChecks.websocket=true}}catch{window.policyChecks.websocket=true}
        for(const [tag,property,path] of [['iframe','src','frame'],['script','src','script'],['img','src','image']]){
          const node=document.createElement(tag);node[property]='https://example.invalid/'+path;document.body.appendChild(node);
        }
        const style=document.createElement('link');style.rel='stylesheet';style.href='https://example.invalid/style';document.head.appendChild(style);
        void 0
        """)
        try await waitJS("window.policyChecks.fetch&&window.policyChecks.xhr&&window.policyChecks.websocket")
        try await waitJS("['connect-src','frame-src','script-src-elem','style-src-elem','img-src'].every(kind=>window.policyChecks.directives.some(value=>value===kind||value===kind.replace('-elem','')))")
        XCTAssertEqual(shell.active?.phase,.interactive)
        XCTAssertEqual(shell.web?.url?.scheme,"commandcenter")
        XCTAssertEqual(fixture.calls,0)
    }
    #endif
}
