import AppKit
import XCTest
import WebKit
@testable import CommandCenter

@MainActor final class WebKitTests: XCTestCase {
    var shell: Shell!
    var directory: URL!
    var process: Process!
    var clipboardWrites=[String]()
    override func setUpWithError() throws {
        directory=FileManager.default.temporaryDirectory.appendingPathComponent("command-center-native-"+UUID().uuidString)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
        process=Process();process.executableURL=Bundle.main.resourceURL!.appendingPathComponent("runtime/node")
        process.arguments=[Bundle.main.resourceURL!.appendingPathComponent("backend.mjs").path,"--data-dir",directory.path,"--port","0"]
        process.currentDirectoryURL=directory;process.standardOutput=FileHandle.nullDevice;process.standardError=FileHandle.nullDevice;try process.run()
        clipboardWrites=[]
        shell=Shell(backend:Backend(directory:directory),clipboardWriter:{[weak self] text in
            self?.clipboardWrites.append(text);return true
        })
        try requireForegroundWebKit(shell.window)
    }
    override func tearDownWithError() throws {
        shell.cancel();shell.window.orderOut(nil);shell=nil
        if process.isRunning {process.terminate();process.waitUntilExit()};try SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:directory)}
    }
    func waitFor(_ condition: @escaping ()->Bool, seconds:Double=8) async throws {
        let limit=Date().addingTimeInterval(seconds)
        while !condition(){if Date()>limit{XCTFail("Condition timed out. Status: \(shell.status.stringValue)");throw NSError(domain:"Timeout",code:1)};try await Task.sleep(nanoseconds:10_000_000)}
    }
    func launch(_ command:String){shell.command.stringValue=command;shell.execute()}
    func js(_ code:String) async throws -> Any? { try await shell.web!.evaluateJavaScript(code) }
    func assertJS<T: Equatable>(_ code:String,_ expected:T) async throws { let value=try await js(code) as? T;XCTAssertEqual(value,expected) }
    func waitJS(_ code:String,in target:FunctionWebView?=nil,context:String="") async throws {
        let limit=Date().addingTimeInterval(8)
        while (try await (target ?? XCTUnwrap(shell.web)).evaluateJavaScript(code) as? Bool) != true {
            if Date()>limit {
                let details:Any?
                if context.isEmpty {details=nil}
                else {details=try? await (target ?? XCTUnwrap(shell.web)).evaluateJavaScript("""
                    JSON.stringify({documentFocus:document.hasFocus(),active:document.activeElement?.tagName,
                      activeIsFind:document.activeElement?.hasAttribute('data-reading-find-input'),
                      value:document.querySelector('[data-reading-find-input]')?.value,
                      status:document.querySelector('[data-reading-find-status]')?.textContent,
                      copyStatus:document.querySelector('[data-reading-copy-status]')?.textContent})
                    """)}
                XCTFail("DOM condition timed out \(context): \(code). \(details ?? "") Native: \(shell.status.stringValue)")
                throw NSError(domain:"DOM timeout",code:1)
            }
            try await Task.sleep(nanoseconds:20_000_000)
        }
    }
    func readyService() async throws {try await waitFor({FileManager.default.fileExists(atPath:self.directory.appendingPathComponent("connection.json").path)})}
    private func key(_ characters:String,code:UInt16,flags:NSEvent.ModifierFlags=[],repeated:Bool=false) throws {
        for type in [NSEvent.EventType.keyDown,.keyUp] {
            let event=try XCTUnwrap(NSEvent.keyEvent(with:type,location:.zero,modifierFlags:flags,
                timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:shell.window.windowNumber,context:nil,
                characters:characters,charactersIgnoringModifiers:characters,isARepeat:repeated && type == .keyDown,keyCode:code))
            NSApp.sendEvent(event)
        }
    }
    // REQ-SH-006/007/008/013, REQ-FF-007/009: actual WebKit document and native buffer.
    func testRealWebKitBufferedSequenceAndSubmitRefusal() async throws {
        launch("SLOW 250");shell.append("the bazinator is broken in CI");shell.tab();shell.append("See the latest CI logs from repo ABC, you'll note that all jobs are failing on bazinator, pls advise")
        XCTAssertFalse(shell.active!.allowsMutation);XCTAssertFalse(shell.overlay.isHidden);XCTAssertTrue(shell.overlay.stringValue.contains("SLOW"))
        try await waitFor({self.shell.active?.phase == .interactive})
        let values=try await js("[document.querySelector('[name=title]').value,document.querySelector('[name=body]').value,document.activeElement.name]") as! [String]
        XCTAssertEqual(values,["the bazinator is broken in CI","See the latest CI logs from repo ABC, you'll note that all jobs are failing on bazinator, pls advise","body"])
        XCTAssertGreaterThan(shell.web!.frame.width,900);XCTAssertGreaterThan(shell.web!.frame.height,300)
        XCTAssertLessThan(shell.samples[0]["visualMs"] as! Double,500)
        try await assertJS("document.querySelector('output')===null",true)
    }
    // REQ-SH-019/020: live native keyboard handoff, restoration and explicit Copy to an injected writer.
    func testPackagedSLOWPortalsFindPreservesDraftsAndRestoresFocus() async throws {
        try XCTSkipUnless(shell.window.isKeyWindow,"Find shortcuts require a key WebKit window")
        let functionDraft="Unsent function draft",commandDraft="HOST UNSUBMITTED"
        try await readyService()
        // A matching installed SLOW entry must use the app's UI and private reader runtime,
        // not an otherwise compatible catalog-selected runtime or the service's UI path.
        let resources=NativeResources.application
        let serviceWeb=directory.appendingPathComponent("service/functions/slow/web")
        let serviceRuntime=directory.appendingPathComponent("service/toolchain/runtime")
        let oldFingerprint=String(repeating:"1",count:64),epoch=resources.runtime.manifest.apiEpoch
        try FileManager.default.createDirectory(at:serviceWeb,withIntermediateDirectories:true)
        try FileManager.default.createDirectory(at:serviceRuntime.appendingPathComponent("browser"),withIntermediateDirectories:true)
        let descriptor:[String:Any]=["apiEpoch":epoch,"fingerprint":oldFingerprint,"directory":serviceRuntime.path]
        let manifest:[String:Any]=["apiEpoch":epoch,"fingerprint":oldFingerprint,"imports":[String:String]()]
        try JSONSerialization.data(withJSONObject:manifest).write(to:serviceRuntime.appendingPathComponent("runtime.json"))
        let catalogFile=directory.appendingPathComponent("packs/catalog.json")
        var catalog=try XCTUnwrap(JSONSerialization.jsonObject(with:Data(contentsOf:catalogFile)) as? [String:Any])
        var commands=try XCTUnwrap(catalog["commands"] as? [[String:Any]])
        let slow=try XCTUnwrap(commands.firstIndex{$0["mnemonic"] as? String=="SLOW"})
        commands[slow]["webDirectory"]=serviceWeb.path
        catalog["commands"]=commands;catalog["runtime"]=descriptor
        try JSONSerialization.data(withJSONObject:catalog).write(to:catalogFile,options:.atomic)
        launch("SLOW 0 PORTALS");shell.append(functionDraft)
        let invocation=try XCTUnwrap(shell.active),view=try XCTUnwrap(shell.web)
        try await waitFor{invocation.phase == .interactive && invocation.readingFindState.available}
        XCTAssertEqual(shell.sdkRuntime.manifest.fingerprint,oldFingerprint)
        XCTAssertEqual(invocation.runtimeFingerprint,resources.runtime.manifest.fingerprint)
        try await assertJS("new URLSearchParams(location.search).get('readingControls')","1")
        let draft="document.querySelector('[name=draft]')"
        let details="document.querySelector('[data-reading-content] details')"
        let find="document.querySelector('[data-reading-find-input]')"
        let matchStatus="document.querySelector('[data-reading-find-status]')?.textContent"
        shell.focusCommand()
        let editor=try XCTUnwrap(shell.command.currentEditor() as? NSTextView)
        editor.insertText(commandDraft,replacementRange:NSRange(location:0,length:editor.string.utf16.count))
        shell.resumeFunction()
        try await waitJS("document.hasFocus() && document.activeElement === \(draft)")

        // Search from WebKit first, then from the real AppKit command field editor.
        let query="inline phrase" // Starts inside <strong> and ends in the following text node.
        let keyCodes:[UInt16]=[34,45,37,34,45,14,49,35,4,15,0,1,14]
        for fromCommand in [false,true] {
            XCTAssertEqual(shell.commandFocused,fromCommand)
            try await assertJS("\(details).open",false)
            try key("f",code:3,flags:.command)
            // No wait between Cmd-F and typing: exercise the native focus handoff.
            for (letter,code) in zip(query,keyCodes) {try key(String(letter),code:code)}
            let origin=fromCommand ? "from command" : "from WebKit"
            try await waitJS("document.activeElement === \(find)",context:origin)
            try await waitJS("\(find)?.value === '\(query)'",context:origin)
            try await waitJS("\(matchStatus) === '1 match'",context:origin)
            try await waitFor{invocation.readingFindState.open}
            XCTAssertTrue(shell.status.stringValue.contains("Escape closes Find"))
            XCTAssertTrue(shell.window.functionHasFirstResponder)
            XCTAssertEqual(shell.command.stringValue,commandDraft)
            try await assertJS("\(draft).value",functionDraft)
            try await assertJS("\(details).open",false)

            try key("\r",code:36)
            try await waitJS("\(details).open && \(matchStatus) === '1 of 1'")
            try key("\u{1b}",code:53)
            try await waitJS("\(find) === null && document.activeElement === \(draft) && !\(details).open")
            try await waitFor{!invocation.readingFindState.open && self.shell.readingFindHandoff == nil}
            XCTAssertTrue(shell.status.stringValue.contains("Escape → command"))
            XCTAssertTrue(shell.window.functionHasFirstResponder)
            try await assertJS("\(draft).value",functionDraft)

            try key("\u{1b}",code:53)
            try await waitFor{self.shell.commandFocused}
            XCTAssertEqual((shell.command.currentEditor() as? NSTextView)?.string,commandDraft)
            XCTAssertTrue(shell.active === invocation);XCTAssertTrue(shell.web === view)
        }

        shell.resumeFunction()
        try await waitJS("document.hasFocus() && document.activeElement === \(draft)")
        _ = try await js("document.querySelector('[data-reading-find] button').click()")
        try await waitJS("document.activeElement === \(find)")
        // Model the native state report not having arrived yet for a toolbar-opened Find.
        invocation.readingFindState.open=false
        try key("\u{1b}",code:53)
        try await waitJS("\(find) === null && document.activeElement === \(draft)")
        // The DOM closes before the native reply. While that reply is pending,
        // Space is still a buffered edit and must not activate the Copy button.
        try await waitFor{self.shell.readingFindHandoff == nil && !invocation.readingFindState.open}
        XCTAssertFalse(shell.commandFocused)
        XCTAssertTrue(clipboardWrites.isEmpty,"Find cannot write to the clipboard")

        let copyStatus="document.querySelector('[data-reading-copy-status]')",copy="\(copyStatus).previousElementSibling"
        try await assertJS("\(copy).focus(); document.hasFocus() && document.activeElement === \(copy)",true)
        try key(" ",code:49)
        try await waitJS("\(copyStatus).textContent === 'Copied.'",context:"after keyboard Copy")
        let text="echo exact fixture Ω\n日本語 🧪\n"
        XCTAssertEqual(clipboardWrites,[text])

        // A script cannot reuse the preceding real gesture to invoke Copy again.
        _ = try await js("\(copy).click();true")
        try await waitJS("\(copyStatus).textContent.startsWith('Copy with a fresh click')",context:"after scripted Copy")
        XCTAssertEqual(clipboardWrites,[text])
        try await assertJS("\(draft).value",functionDraft)
    }
    func testReadingMessagesRequireTheNativeGrantAndAnAvailableReader() async throws {
        try XCTSkipUnless(shell.window.isKeyWindow,"Copy admission requires a key WebKit window")
        for (command,granted,error) in [("LINK",false,"unavailable"),("SLOW 0",true,"not_current")] {
            launch(command)
            let invocation=try XCTUnwrap(shell.active)
            try await waitFor{invocation.phase == .interactive && self.shell.window.functionHasFirstResponder}
            XCTAssertEqual(invocation.supportsReadingControls,granted)
            try await assertJS("new URLSearchParams(location.search).has('readingControls')",granted)
            _ = try await js("""
                window.copyReadingReply=null;
                const host=window.commandCenterHost,reply=host.reply.bind(host);
                host.reply=(id,body)=>{if(id===-1)window.copyReadingReply=body.error?.code??'copied';else reply(id,body);};
                const send=body=>window.webkit.messageHandlers.commandCenter.postMessage({entryId:'root',transitionToken:'root',...body});
                if (!\(granted)) send({kind:'readingState',available:true,open:true});
                send({kind:'copyReadingText',id:-1,text:'must not copy'});
                true
                """)
            try await waitJS("window.copyReadingReply !== null")
            try await assertJS("window.copyReadingReply",error)
            XCTAssertEqual(invocation.readingFindState,ReadingFindState())
            XCTAssertTrue(clipboardWrites.isEmpty)
            try key("\u{1b}",code:53)
            XCTAssertTrue(shell.commandFocused,"Neither invocation has a Find panel that can consume Escape")
        }
    }

    // Keep the DOM responsive while withholding its Escape acknowledgement.
    private func holdFindDismissReplies() async throws {
        _ = try await js("""
            window.findDismissReplies=[];
            {const host=window.commandCenterHost,original=host.readingFind.bind(host);
             host.readingFind=(...args)=>{
               const consumed=original(...args);
               if(args[2]==='dismiss')return new Promise(resolve=>window.findDismissReplies.push(()=>resolve(consumed)));
               return consumed;
             };}
            true
            """)
    }

    // REQ-SH-019: preserve command typing and distinct Escapes during an outstanding dismiss.
    func testPendingFindDismissPreservesRapidCommandTypingAndDistinctEscapes() async throws {
        try XCTSkipUnless(shell.window.isKeyWindow,"Find shortcuts require a key WebKit window")
        launch("SLOW 0 PORTALS");shell.append("Untouched function draft")
        let invocation=try XCTUnwrap(shell.active)
        try await waitFor{invocation.phase == .interactive && invocation.readingFindState.available}
        let draft="document.querySelector('[name=draft]')",find="document.querySelector('[data-reading-find-input]')"
        let escape="\u{1b}"
        try await holdFindDismissReplies()

        for scenario in ["closed", "no reply", "toolbar open"] {
            shell.focusCommand()
            let editor=try XCTUnwrap(shell.command.currentEditor() as? NSTextView)
            editor.insertText("HOST DRAFT",replacementRange:NSRange(location:0,length:editor.string.utf16.count))
            shell.resumeFunction()
            try await waitJS("document.hasFocus() && document.activeElement === \(draft)")
            if scenario=="toolbar open" {
                _ = try await js("document.querySelector('[data-reading-find] button').click()")
                try await waitJS("document.activeElement === \(find)")
                invocation.readingFindState.open=false // The toolbar report can lag behind the actual DOM.
            }

            try key(escape,code:53)
            let handoff=try XCTUnwrap(shell.readingFindHandoff)
            XCTAssertEqual(handoff.action,.dismiss)
            try key(escape,code:53,repeated:true)
            XCTAssertTrue(handoff.inputs.isEmpty,"Holding Escape isn't a second press")
            if scenario=="toolbar open" {
                try key("x",code:7)
                try key(escape,code:53)
                XCTAssertEqual(handoff.inputs.last,.escape)
            }
            try key("s",code:1);try key("t",code:17)
            XCTAssertEqual(handoff.inputs.compactMap(\.characters),scenario=="toolbar open" ? ["x","s","t"] : ["s","t"])
            XCTAssertFalse(shell.commandFocused)
            XCTAssertEqual(shell.command.stringValue,"HOST DRAFT")
            try await waitJS("window.findDismissReplies.length === 1 && \(find) === null")
            if scenario != "no reply" {_ = try await js("window.findDismissReplies.shift()();true")}
            try await waitFor{self.shell.commandFocused}
            XCTAssertEqual((shell.command.currentEditor() as? NSTextView)?.string,"HOST DRAFTST",scenario)
            XCTAssertTrue(shell.active === invocation)
            try key(escape,code:53,repeated:true)
            XCTAssertTrue(shell.active === invocation,"Repeats of the reader Escape cannot cancel after focus returns")
            try await assertJS("\(draft).value","Untouched function draft")
            if scenario=="no reply" {_ = try await js("window.findDismissReplies.shift()();true")}
        }

        shell.resumeFunction()
        try await waitJS("document.hasFocus() && document.activeElement === \(draft)")
        try key(escape,code:53);try key("x",code:7);try key(escape,code:53)
        let dismiss=try XCTUnwrap(shell.readingFindHandoff)
        try key("f",code:3,flags:.command)
        XCTAssertTrue(shell.readingFindHandoff === dismiss,"Cmd-F cannot supersede a pending cancellation")
        try key("h",code:4)
        try await waitJS("window.findDismissReplies.length === 1 && \(find) === null")
        _ = try await js("window.findDismissReplies.shift()();true")
        try await waitFor{self.shell.active==nil}
        XCTAssertEqual((shell.command.currentEditor() as? NSTextView)?.string,"H","Typing after cancel starts a fresh command")
    }

    // REQ-SH-019: Return runs before a later Escape, but neither that Escape
    // nor any trailing text may reach the function launched by Return.
    func testPendingFindDismissReplaysReturnBeforeLaterEscape() async throws {
        try XCTSkipUnless(shell.window.isKeyWindow,"Find shortcuts require a key WebKit window")
        let escape="\u{1b}"
        shell.readingFindHandoffDelay={action in
            action == .dismiss ? .seconds(5) : ReadingFindHandoff.delay(for:action)
        }
        for findOpen in [false,true] {
            launch("SLOW 0 PORTALS")
            let invocation=try XCTUnwrap(shell.active),view=try XCTUnwrap(shell.web)
            try await waitFor{invocation.phase == .interactive && invocation.readingFindState.available}
            try await waitJS("document.hasFocus()",in:view)
            if findOpen {
                try key("f",code:3,flags:.command)
                try await waitFor{invocation.readingFindState.open && self.shell.readingFindHandoff==nil}
            }
            try await holdFindDismissReplies()

            try key(escape,code:53)
            if findOpen {
                try key("x",code:7);try key(escape,code:53) // Only this Escape focuses command.
            }
            for (letter,code) in zip(["h","o","s","t"],[4,31,1,17] as [UInt16]) {try key(letter,code:code)}
            try key("\r",code:36)
            try key(escape,code:53);try key("x",code:7)
            XCTAssertTrue(shell.active === invocation)
            try await waitJS("window.findDismissReplies?.length === 1 && (window.findDismissReplies.shift()(),true)",in:view)
            try await waitFor{self.shell.active?.mnemonic == "HOST"}
            XCTAssertEqual(shell.command.stringValue,"HOST")
            XCTAssertFalse(shell.commandFocused,"The old Escape cannot move focus in HOST")
            XCTAssertTrue(try XCTUnwrap(shell.active).pending.isEmpty,"Replay must stop when Return changes the destination")
        }
    }

    // REQ-SH-019: delay execution in WebKit, not just delivery of its reply.
    func testFindDismissStillClosesAfterNativeHandoffExpires() async throws {
        try XCTSkipUnless(shell.window.isKeyWindow,"Find shortcuts require a key WebKit window")
        launch("SLOW 0 PORTALS");shell.append("Untouched function draft")
        let invocation=try XCTUnwrap(shell.active),view=try XCTUnwrap(shell.web)
        try await waitFor{invocation.phase == .interactive && invocation.readingFindState.available}
        try key("f",code:3,flags:.command)
        try await waitFor{invocation.readingFindState.open && self.shell.readingFindHandoff == nil}
        let find="document.querySelector('[data-reading-find-input]')",draft="document.querySelector('[name=draft]')"
        try await waitJS("document.activeElement === \(find)")
        // Queue a slow script ahead of the dismiss so its JS guard runs after the 400 ms deadline.
        view.evaluateJavaScript("""
            const until = performance.now() + 1000;
            while (performance.now() < until) {}
            true;
            """,completionHandler:nil)
        try key("\u{1b}",code:53);try key("x",code:7)
        let handoff=try XCTUnwrap(shell.readingFindHandoff)
        try await waitFor{self.shell.readingFindHandoff == nil}
        XCTAssertTrue(handoff.expired,"The native timer must fire before WebKit executes dismiss")
        XCTAssertFalse(shell.commandFocused,"Timeout must not spend the Escape intended for Find")
        try await waitJS("\(find) === null && document.activeElement === \(draft)")
        try await assertJS("\(draft).value","Untouched function draft")
        XCTAssertTrue(shell.active === invocation)
        XCTAssertTrue(shell.window.functionHasFirstResponder)
        XCTAssertFalse(shell.commandFocused,"A late reply cannot run another shell Escape")
    }

    // REQ-SH-019: hold the actual open acknowledgement while WebKit keeps handling later actions.
    func testPendingFindOpenYieldsToEscapeAndExpiryWithoutReplaying() async throws {
        try XCTSkipUnless(shell.window.isKeyWindow,"Find shortcuts require a key WebKit window")
        shell.readingFindHandoffDelay={_ in .seconds(5)}
        launch("SLOW 0 PORTALS");shell.append("original draft")
        let invocation=try XCTUnwrap(shell.active)
        try await waitFor{invocation.phase == .interactive && invocation.readingFindState.available}
        let draft="document.querySelector('[name=draft]')",find="document.querySelector('[data-reading-find-input]')"
        try await waitJS("document.hasFocus() && document.activeElement === \(draft)")
        _ = try await js("""
            window.findCalls=[];
            window.findOpenReplies=[];
            {const find=window.commandCenterHost.readingFind;
             window.commandCenterHost.readingFind=(...args)=>{
               const accepted=find(...args);
               window.findCalls.push([args[2],accepted]);
               if(args[2]==='open')return new Promise(resolve=>window.findOpenReplies.push(()=>resolve(accepted)));
               return accepted;
             };}
            true
            """)

        try key("f",code:3,flags:.command)
        try key("x",code:7)
        XCTAssertEqual(shell.readingFindHandoff?.inputs.compactMap(\.characters),["x"])
        try key("\u{1b}",code:53)
        try key("z",code:6)
        XCTAssertEqual(shell.readingFindHandoff?.action,.dismiss)
        try await waitJS("window.findCalls.length >= 2")
        try await waitFor{self.shell.readingFindHandoff == nil}
        try await assertJS("JSON.stringify(window.findCalls)",#"[["open",true],["dismiss",true]]"#)
        XCTAssertTrue(shell.window.functionHasFirstResponder,"Escape closed Find instead of focusing the command field")
        try await assertJS("\(find) === null && document.activeElement === \(draft)",true)
        _ = try await js("window.findOpenReplies.shift()();window.findCalls=[];true")

        shell.readingFindHandoffDelay=nil // Exercise the real timeout with the reply held.
        try key("f",code:3,flags:.command)
        try key("x",code:7)
        try await waitJS("window.findOpenReplies.length === 1")
        let expired=try XCTUnwrap(shell.readingFindHandoff)
        try await waitFor{self.shell.readingFindHandoff == nil}
        XCTAssertTrue(expired.expired)
        try await waitJS("window.findCalls.some(([action])=>action==='cancelOpen')")
        try await assertJS("JSON.stringify(window.findCalls)",#"[["open",true],["cancelOpen",true]]"#)
        try await assertJS("\(find) === null && document.activeElement === \(draft)",true)
        XCTAssertTrue(shell.window.functionHasFirstResponder)

        // A fresh Cmd-F can accept text even if the timed-out reply arrives first.
        shell.readingFindHandoffDelay={_ in .seconds(5)}
        // Model WebKit reporting focus a little after AppKit takes the responder.
        _ = try await js("""
            window.findFocusChecks=0;
            {const hasFocus=document.hasFocus;
             document.hasFocus=function(){
               if (++window.findFocusChecks < 3) return false;
               document.hasFocus=hasFocus;return hasFocus.call(this);
             };}
            true
            """)
        try key("f",code:3,flags:.command)
        let fresh=try XCTUnwrap(shell.readingFindHandoff)
        try key("f",code:3,flags:.command)
        XCTAssertTrue(shell.readingFindHandoff === fresh,"Repeated Cmd-F must not replace the live queue")
        try key("n",code:45)
        try await waitJS("window.findOpenReplies.length === 2 && \(find)?.value === ''")
        _ = try await js("window.findOpenReplies.splice(0).forEach(reply=>reply());true")
        try await waitJS("document.activeElement === \(find) && \(find)?.value === 'n'",context:"after fresh open reply")
        try await assertJS("window.findFocusChecks",3)

        try key("f",code:3,flags:.command)
        for _ in 0...ReadingFindHandoff.maximumEvents {try key("x",code:7)}
        try await waitJS("window.findOpenReplies.length === 1")
        _ = try await js("window.findOpenReplies.shift()();true")
        try await waitFor{self.shell.readingFindHandoff==nil}
        XCTAssertTrue(shell.status.stringValue.contains("Retype your search"))
        try await assertJS("\(find)?.value","n")
        try await assertJS("\(draft).value","original draft")
        XCTAssertTrue(clipboardWrites.isEmpty)
    }
    func testNonReaderEscapeKeepsNormalAutoRepeat() throws {
        launch("SLOW 200")
        try key("\u{1b}",code:53)
        XCTAssertTrue(shell.commandFocused)
        XCTAssertNotNil(shell.active)
        try key("\u{1b}",code:53,repeated:true)
        XCTAssertNil(shell.active)
    }

    // REQ-SH-004/007/008/014: first Escape is focus only, completion cannot steal focus.
    func testEscapePausesLoadingThenResumeAndCancel() async throws {
        launch("SLOW 200");let id=shell.active!.id;shell.append("kept draft");shell.escape()
        XCTAssertTrue(shell.commandFocused);XCTAssertEqual(shell.active?.id,id);XCTAssertEqual(shell.active?.pending.segments,["kept draft"])
        try await waitFor({self.shell.active?.viewReady == true});XCTAssertTrue(shell.commandFocused);XCTAssertFalse(shell.active!.focused)
        shell.resumeFunction();try await waitFor({self.shell.active?.phase == .interactive});try await assertJS("document.querySelector('[name=title]').value","kept draft")
        shell.escape();XCTAssertNotNil(shell.active);XCTAssertTrue(shell.commandFocused);shell.escape();XCTAssertNil(shell.active);XCTAssertNil(shell.web)
    }
    func testLateLaunchCannotClaimCurrentGenerationAndFreshState() async throws {
        launch("SLOW 1000");let old=shell.active!.id;weak var oldWeb=shell.web;shell.append("discard me");shell.cancel();launch("SLOW 0")
        let current=shell.active!.id;XCTAssertNotEqual(old,current);shell.message(["kind":"viewReady"],generation:old);shell.message(["kind":"error","message":"stale"],generation:old)
        try await waitFor({self.shell.active?.phase == .interactive});try await assertJS("document.querySelector('[name=title]').value","")
        try await waitFor({oldWeb == nil});XCTAssertEqual(shell.content.subviews.filter{$0 is WKWebView}.count,1)
        shell.cancel();XCTAssertEqual(shell.content.subviews.filter{$0 is WKWebView}.count,0)
    }
    func testFocusFailuresAndUnsupportedTabAreExplicit() async throws {
        for tail in ["NOFOCUS","TWOFOCUS","HIDDEN","DISABLED","FAIL","RENDERFAIL"] {
            launch("SLOW 0 "+tail);try await waitFor({self.shell.active?.phase == .error});XCTAssertTrue(shell.overlay.stringValue.contains("ERROR"));shell.cancel()
        }
        launch("SLOW 100");shell.tab();shell.tab();try await waitFor({self.shell.active?.phase == .error});XCTAssertTrue(shell.overlay.stringValue.contains("unsupported"))
    }
    // REQ-DR-005/006/007/009, REQ-BW-008: actual UI form -> native proxy -> isolated worker.
    func testDRQSAdd42SubmitHistoryAndRefreshKeepsDraft() async throws {
        try await readyService();launch("DRQS A 42");shell.append("Native integration report");shell.tab();shell.append("Literal evidence <script>window.bad=true</script>")
        try await waitFor({self.shell.active?.phase == .interactive})
        try await assertJS("document.querySelector('[name=group]').value","42")
        // Screen readiness is independent of the directory/identity reads needed to submit.
        try await waitJS("document.querySelector('form .actions button')?.disabled === false")
        _=try await js("document.querySelector('form').requestSubmit()")
        try await waitJS("!!document.querySelector('[name=comment]') && document.querySelector('form.update > button')?.disabled === false")
        try await waitFor({self.shell.web != nil && self.shell.active?.phase == .interactive})
        try await assertJS("window.bad===undefined",true)
        XCTAssertTrue(shell.functionChrome.refresh.isHidden);XCTAssertFalse(shell.functionChrome.refresh.isEnabled)
        _=try await js("document.querySelector('[name=comment]').value='draft comment';document.querySelector('.section-heading button').click()")
        try await Task.sleep(nanoseconds:150_000_000)
        try await assertJS("document.querySelector('[name=comment]').value","draft comment")
        _=try await js("document.querySelector('[name=state]').value='N';document.querySelector('[name=owner]').value='owner@example.com';document.querySelector('form').requestSubmit()")
        try await waitJS("document.querySelectorAll('.history section').length === 1 && document.querySelector('[name=comment]')?.value === ''")
        try await assertJS("document.querySelectorAll('.history section').length",1)
        try await assertJS("document.querySelector('[name=comment]').value","")
    }
    func testReadOnlyHOSTAndUndeliverableText() async throws {
        try await readyService();launch("HOST");try await waitFor({self.shell.active?.phase == .interactive},seconds:15)
        try await assertJS("document.activeElement.classList.contains('host')",true)
        XCTAssertTrue(shell.functionChrome.refresh.isHidden);XCTAssertFalse(shell.functionChrome.refresh.isEnabled)
        for _ in 0..<500 {if (try await js("!!document.querySelector('.service-layout .link')") as? Bool)==true{break};try await Task.sleep(nanoseconds:20_000_000)}
        _=try await js("document.querySelector('.service-layout .link').click();document.querySelector('.function-actions button').focus();document.querySelector('.function-actions button').click()")
        var refreshed=false
        for _ in 0..<500 {refreshed=(try await js("document.querySelector('.host').getAttribute('aria-busy')==='false'") as? Bool)==true;if refreshed{break};try await Task.sleep(nanoseconds:20_000_000)}
        XCTAssertTrue(refreshed)
        try await assertJS("document.querySelectorAll('.service-layout tr.selected').length",1)
        try await assertJS("document.activeElement===document.querySelector('.function-actions button')",true)
        launch("HOST");shell.append("undeliverable");try await waitFor({self.shell.active?.phase == .error},seconds:15)
        XCTAssertTrue(shell.overlay.stringValue.contains("Queued text"))
    }

    // REQ-SH-018, REQ-NV-003/007: actual STRAG list, detail and pointer Back, in the same document.
    func testSTRAGControlRowShowsAndRestoresEntryContext() async throws {
        try await readyService()
        let history=shell.collector.directory,id="fixture-transition"
        try FileManager.default.createDirectory(at:history,withIntermediateDirectories:true)
        var record:[String:Any]=["id":id,"mnemonic":"HOST","packId":"cc.system","functionId":"host","revision":"fixture","command":"HOST","kind":"launch","startedAt":ISO8601DateFormatter().string(from:Date()),"elapsedMs":700,"straggler":true,"sloEligible":true,"outcome":"ready","phases":[:],"operations":[],"context":[:]]
        let fixture=history.appendingPathComponent(id+".json")
        try JSONSerialization.data(withJSONObject:record).write(to:fixture,options:.atomic)
        launch("STRAG");let invocation=try XCTUnwrap(shell.active),view=try XCTUnwrap(shell.web),rootToken=invocation.transitionToken
        let chrome=shell.functionChrome
        let row="[data-nav-item=fixture-transition] button"
        try await waitJS("!!document.querySelector('\(row)')")
        try await waitFor{invocation.phase == .interactive && chrome.context.stringValue=="Local history"}
        XCTAssertEqual(chrome.mnemonic.stringValue,"STRAG");XCTAssertEqual(chrome.title.stringValue,invocation.contracts["STRAG"]?.title)
        XCTAssertFalse(chrome.back.isEnabled);XCTAssertTrue(chrome.next.isHiddenOrHasHiddenAncestor)
        try await waitFor{chrome.refresh.isEnabled}
        try await assertJS("new URLSearchParams(location.search).get('screenRefresh')","1")
        try await assertJS("!document.querySelector('.function-actions button')",true)
        _=try await js("""
            window.refreshCalls=[];window.refreshFocus=document.activeElement;
            {const refresh=window.commandCenterHost.refresh;
             window.commandCenterHost.refresh=(...args)=>{window.refreshCalls.push(args);return refresh(...args);};}
            true
            """)
        let grant=try XCTUnwrap(invocation.refreshState.requestToken),firstResponder=shell.window.firstResponder
        shell.command.stringValue="STRAG DRAFT"
        record["elapsedMs"]=800
        try JSONSerialization.data(withJSONObject:record).write(to:fixture,options:.atomic)
        chrome.refresh.performClick(nil);shell.refreshScreen()
        try await waitJS("document.querySelector('[data-nav-item=fixture-transition]').textContent.includes('800 ms')")
        try await waitFor{chrome.refresh.isEnabled}
        try await assertJS("JSON.stringify(window.refreshCalls)","[[\"root\",\"\(rootToken)\",\(grant)]]")
        try await assertJS("document.activeElement===window.refreshFocus",true)
        XCTAssertTrue(shell.window.firstResponder===firstResponder);XCTAssertEqual(shell.command.stringValue,"STRAG DRAFT")
        XCTAssertTrue(shell.active===invocation);XCTAssertTrue(shell.web===view)
        _=try await js("document.querySelector('\(row)').focus();document.querySelector('\(row)').click()")
        try await waitFor{invocation.phase == .interactive && chrome.context.stringValue=="Transition detail"}
        XCTAssertTrue(chrome.back.isEnabled);XCTAssertTrue(shell.web===view)
        let child=invocation.entryID,childToken=invocation.transitionToken
        shell.message(["kind":"chrome","entryId":"root","transitionToken":rootToken,"context":"Covered"],generation:invocation.id)
        XCTAssertEqual(chrome.context.stringValue,"Transition detail")
        shell.focusCommand();shell.command.stringValue="STRAG DRAFT"
        chrome.back.performClick(nil)
        try await waitFor{invocation.entryID=="root" && invocation.phase == .interactive && chrome.context.stringValue=="Local history"}
        XCTAssertFalse(shell.commandFocused);XCTAssertEqual(shell.command.stringValue,"STRAG DRAFT")
        XCTAssertTrue(shell.web===view);XCTAssertFalse(chrome.back.isEnabled)
        shell.message(["kind":"chrome","entryId":child,"transitionToken":childToken,"context":"Retired"],generation:invocation.id)
        shell.message(["kind":"chrome","entryId":"root","transitionToken":rootToken,"context":"Old display"],generation:invocation.id)
        shell.message(["kind":"chrome","entryId":"root","context":"Missing token"],generation:invocation.id)
        shell.message(["kind":"chrome","entryId":"root","transitionToken":invocation.transitionToken,"context":String(repeating:"a",count:241)],generation:invocation.id)
        XCTAssertEqual(chrome.context.stringValue,"Local history")
    }

    func testRefreshBridgeFailureWaitsForAFreshGrant() async throws {
        try await readyService();launch("STRAG")
        let invocation=try XCTUnwrap(shell.active),button=shell.functionChrome.refresh
        try await waitFor{button.isEnabled}
        for (body,status) in [("return false","Refresh is no longer available for this screen."),("throw new Error('fixture failure')","fixture failure")] {
            let grant=try XCTUnwrap(invocation.refreshState.requestToken)
            _=try await js("window.commandCenterHost.refresh=()=>{\(body)};true")
            shell.refreshScreen()
            try await waitFor{self.shell.status.stringValue.contains(status)}
            XCTAssertFalse(button.isHidden);XCTAssertFalse(button.isEnabled);XCTAssertEqual(button.title,"Refresh")
            shell.message(["kind":"refreshState","entryId":invocation.entryID,"transitionToken":invocation.transitionToken,"available":true,"busy":false,"requestToken":grant],generation:invocation.id)
            XCTAssertFalse(button.isEnabled)
            shell.focusCommand();shell.resumeFunction()
            try await waitFor{button.isEnabled}
        }
    }

    func testAcceptedMutationSurvivesRetirementAndLateBridgeIsRefused() async throws {
        try await readyService();launch("SLOW 0");try await waitFor({self.shell.active?.phase == .interactive})
        let id=shell.active!.id
        let input:[String:Any]=["title":"Accepted before cancel","body":"Independent persisted work","group":42,"actor":["kind":"agent","id":"native-test"],"requesters":[["kind":"employee","id":"test@example.com"]]]
        shell.message(["kind":"rpc","entryId":"root","id":100,"function":"DRQS","operation":"create","input":input],generation:id)
        shell.cancel()
        shell.message(["kind":"rpc","entryId":"root","id":101,"function":"DRQS","operation":"create","input":input],generation:id)
        var records=[[String:Any]]()
        for _ in 0..<100 {
            let result=await withCheckedContinuation { continuation in shell.backend.request(["function":"DRQS","operation":"list","input":[:]]){continuation.resume(returning:$0)} }
            records=result["result"] as? [[String:Any]] ?? []
            if !records.isEmpty {break};try await Task.sleep(nanoseconds:10_000_000)
        }
        XCTAssertEqual(records.count,1);XCTAssertNil(shell.active);XCTAssertNil(shell.web)
    }


    func testInputArrivingDuringDrainPausesAndResumesWithoutDuplicates() async throws {
        launch("SLOW 0");shell.append("prefix");shell.escape()
        try await waitFor({self.shell.active?.viewReady == true})
        // Hold WebKit briefly while native input continues, forcing a second pending batch.
        shell.web!.evaluateJavaScript("{ const until = performance.now()+150; while(performance.now()<until){}; }") {_,_ in}
        shell.resumeFunction();XCTAssertTrue(shell.active!.inFlight)
        shell.append(" suffix");shell.tab();shell.append("body");shell.escape()
        try await waitFor({self.shell.active?.inFlight == false})
        XCTAssertTrue(shell.commandFocused);XCTAssertEqual(shell.active!.pending.segments,[" suffix","body"])
        shell.resumeFunction();try await waitFor({self.shell.active?.phase == .interactive})
        let values=try await js("[document.querySelector('[name=title]').value,document.querySelector('[name=body]').value]") as! [String]
        XCTAssertEqual(values,["prefix suffix","body"])
    }
    func testCommittedCompositionCannotFallBetweenBufferedAndDirectInput() async throws {
        launch("SLOW 100")
        shell.capture.setMarkedText("未確定",selectedRange:NSRange(location:3,length:0),replacementRange:NSRange(location:NSNotFound,length:0))
        try await waitFor({self.shell.active?.viewReady == true})
        try await Task.sleep(nanoseconds:100_000_000)
        XCTAssertNotEqual(shell.active?.phase,.interactive)
        shell.capture.insertText("確定",replacementRange:NSRange(location:NSNotFound,length:0))
        try await waitFor({self.shell.active?.phase == .interactive})
        try await assertJS("document.querySelector('[name=title]').value","確定")
    }
    func testPreReadyMutationRejectedBeforeBackendAdmission() async throws {
        try await readyService();launch("SLOW 500");let generation=shell.active!.id
        shell.message(["kind":"rpc","entryId":"root","id":99,"function":"DRQS","operation":"create","input":["title":"must not commit","body":"body","group":42]],generation:generation)
        let result=await withCheckedContinuation { continuation in shell.backend.request(["function":"DRQS","operation":"list","input":[:]]){continuation.resume(returning:$0)} }
        XCTAssertEqual((result["result"] as? [Any])?.count,0)
    }
}
