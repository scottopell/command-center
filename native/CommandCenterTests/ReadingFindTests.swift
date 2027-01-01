import AppKit
import WebKit
import XCTest
@testable import CommandCenter

extension ReadingFindHandoff.Input {
    var characters:String? {
        if case .key(let event)=self {return event.characters}
        return nil
    }
}

@MainActor final class ReadingFindTests:XCTestCase {
    private func key(_ text:String,_ modifiers:NSEvent.ModifierFlags=[],code:UInt16=0) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:modifiers,timestamp:0,
            windowNumber:0,context:nil,characters:text,charactersIgnoringModifiers:text,isARepeat:false,keyCode:code))
    }

    func testOnlyFindKeyEquivalentsAreRecognized() throws {
        XCTAssertEqual(ReadingFindAction.shortcut(try key("f",.command)),.open)
        XCTAssertEqual(ReadingFindAction.shortcut(try key("g",.command)),.next)
        XCTAssertEqual(ReadingFindAction.shortcut(try key("G",[.command,.shift])),.previous)
        for (text,flags) in [("F",NSEvent.ModifierFlags([.command,.shift])),("g",[.command,.option]),
                             ("g",[.command,.control]),("g",[]),("[",.command)] {
            XCTAssertNil(ReadingFindAction.shortcut(try key(text,flags)))
        }
    }

    func testHandoffOnlyBuffersBoundedEditingKeysBeforeDeadline() throws {
        let transition=Invocation("SLOW","").transition
        let handoff=ReadingFindHandoff(transition:transition,action:.open,deadline:.now() + .seconds(10))
        XCTAssertTrue(handoff.intercept(try key("é",.option)))
        XCTAssertTrue(handoff.intercept(try key("\u{7f}",code:51)))
        XCTAssertTrue(handoff.intercept(try key("\r",code:36)))
        XCTAssertTrue(handoff.intercept(try key("\t",code:48)))
        for command in ["a","c","v","x","z"] {XCTAssertTrue(handoff.intercept(try key(command,.command)))}
        XCTAssertTrue(handoff.intercept(try key("\u{7f}",.command,code:51)))
        XCTAssertTrue(handoff.intercept(try key("h",.control)))
        XCTAssertFalse(handoff.intercept(try key("[",.command)))
        XCTAssertEqual(handoff.inputs.compactMap(\.characters),["é","\u{7f}"])
        for _ in handoff.inputs.count..<ReadingFindHandoff.maximumEvents {XCTAssertTrue(handoff.intercept(try key("x")))}
        XCTAssertEqual(handoff.inputs.count,ReadingFindHandoff.maximumEvents)
        XCTAssertFalse(handoff.overflowed)
        XCTAssertTrue(handoff.intercept(try key("x")))
        XCTAssertTrue(handoff.overflowed)
        XCTAssertTrue(handoff.inputs.isEmpty,"Overflow must refuse the whole batch rather than replay a truncated search")
        XCTAssertTrue(handoff.intercept(try key("y")))
        XCTAssertTrue(handoff.inputs.isEmpty)

        let expired=ReadingFindHandoff(transition:transition,action:.open,deadline:.now() - .seconds(1))
        XCTAssertTrue(expired.intercept(try key("q")))
        XCTAssertTrue(expired.inputs.isEmpty)
    }

    func testDismissBuffersNativeCommandEditingSubmitAndEscapeInOrder() throws {
        let handoff=ReadingFindHandoff(transition:Invocation("SLOW","").transition,action:.dismiss)
        let keys=[try key("h"),try key("\u{f702}",code:123),try key("h",.control),try key("a",.command),
                  try key("\t",code:48),try key("\r",code:36)]
        for event in keys {XCTAssertTrue(handoff.intercept(event))}
        XCTAssertFalse(handoff.intercept(try key("q",.command)))
        handoff.recordEscape()
        let next=try key("x")
        XCTAssertTrue(handoff.intercept(next))
        XCTAssertEqual(handoff.dismissInputs,keys.map(ReadingFindHandoff.Input.key) + [.escape,.key(next)])
    }

    func testDismissFallbackRespectsFindAndOverflowKeepsOnlyEscapes() throws {
        let transition=Invocation("SLOW","").transition
        let closed=ReadingFindHandoff(transition:transition,action:.dismiss)
        XCTAssertFalse(closed.findConsumedEscape(nil))
        XCTAssertTrue(closed.findConsumedEscape(true))
        XCTAssertTrue(closed.intercept(try key("\r",code:36)))
        for _ in 1..<ReadingFindHandoff.maximumEvents {XCTAssertTrue(closed.intercept(try key("x")))}
        closed.recordEscape() // Also enforce the bound when Escape fills the queue.
        XCTAssertTrue(closed.overflowed)
        XCTAssertTrue(closed.intercept(try key("q")))
        for _ in 0..<3 {closed.recordEscape()}
        XCTAssertEqual(closed.dismissInputs,[.escape,.escape])

        closed.observeOpenFind() // The toolbar's report can arrive during the handoff.
        XCTAssertTrue(closed.findConsumedEscape(nil))
        XCTAssertTrue(closed.findConsumedEscape(true))
        XCTAssertFalse(closed.findConsumedEscape(false),"An explicit DOM response takes precedence over native state")
        let superseded=ReadingFindHandoff(transition:transition,action:.dismiss,supersededOpen:"earlier")
        XCTAssertTrue(superseded.findConsumedEscape(nil))
    }

    func testCopyWritesExactTextAtUTF8LimitAndReportsRefusals() {
        var copied=[String]()
        let exact=String(repeating:"é",count:ReadingTextCopy.maximumBytes/2)
        func reply(_ text:Any?) -> [String:Any] {
            ReadingTextCopy.reply(text:text){copied.append($0);return true}
        }
        func error(_ result:[String:Any]) -> String? {(result["error"] as? [String:String])?["code"]}
        XCTAssertEqual(error(reply(exact+"!")),"too_large")
        XCTAssertEqual(error(reply("")),"invalid_text")
        XCTAssertEqual(error(reply(1)),"invalid_text")
        XCTAssertTrue(copied.isEmpty)
        XCTAssertEqual(reply(exact)["ok"] as? Bool,true)
        XCTAssertEqual(copied,[exact])
        XCTAssertEqual(error(ReadingTextCopy.reply(text:"example",write:{_ in false})),"unavailable")
    }

    func testOnlyTheBundledSlowUIQualifiesForReadingControls() throws {
        let resources=NativeResources.application
        let slow=try XCTUnwrap(resources.catalog.commands.first{$0.mnemonic=="SLOW"})
        let bundled=slow.directory(in:resources.directory)
        let data=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        func readingDirectory(_ target:FunctionCatalog.Command) -> URL? {
            resources.readingControlsDirectory(for:target,dataDirectory:data)
        }
        XCTAssertEqual(readingDirectory(slow),bundled.resolvingSymlinksInPath())

        let host=try XCTUnwrap(resources.catalog.commands.first{$0.mnemonic=="HOST"})
        XCTAssertNil(readingDirectory(host))
        func slowTarget(pack:String="cc.system",id:String="slow",revision:String?=nil,web:URL) -> FunctionCatalog.Command {
            FunctionCatalog.Command(mnemonic:"SLOW",title:slow.title,id:id,packId:pack,revision:revision ?? slow.revision,
                apiEpoch:slow.apiEpoch,checkedWith:nil,unavailableReason:nil,uiDirectory:nil,webDirectory:web.path,operations:nil)
        }
        let serviceCopy=data.appendingPathComponent("service/functions/slow/web")
        for untrusted in [slowTarget(pack:"private.pack",web:bundled),slowTarget(id:"other",web:bundled),
                          slowTarget(revision:"other",web:bundled),slowTarget(revision:"other",web:serviceCopy),
                          slowTarget(web:data.appendingPathComponent("packs/builds/slow/web")),
                          slowTarget(web:host.directory(in:resources.directory))] {
            XCTAssertNil(readingDirectory(untrusted))
        }
        for catalogDirectory in [bundled,serviceCopy] {
            XCTAssertEqual(readingDirectory(slowTarget(web:catalogDirectory)),bundled.resolvingSymlinksInPath(),
                "Matching catalogs select the actual app UI, never the service copy")
        }
    }

    func testDisplayScopeAndWindowlessCopyRefusal() throws {
        _ = NSApplication.shared
        let backend=isolatedBackend(),directory=backend.directory
        let suite="reading-find-tests.\(UUID())",defaults=try XCTUnwrap(UserDefaults(suiteName:suite))
        defer {
            defaults.removePersistentDomain(forName:suite)
            try? SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:directory)}
        }
        try FileManager.default.createDirectory(at:directory.appendingPathComponent("browser"),withIntermediateDirectories:true)
        let manifest="{\"apiEpoch\":1,\"fingerprint\":\"\(String(repeating:"0",count:64))\",\"imports\":{}}"
        try Data(manifest.utf8).write(to:directory.appendingPathComponent("runtime.json"))
        let resources=NativeResources(directory:directory,catalog:FunctionCatalog(commands:[],localSourceOrigins:[]),runtime:try SDKRuntime(directory:directory))
        let shell=Shell(resources:resources,backend:backend,clipboardWriter:{_ in XCTFail("A non-key window wrote to the clipboard");return true},
            externalOpener:{_ in false},cookieReader:ChromeCookieReader(chromeDirectory:directory.appendingPathComponent("chrome"),passwordProvider:{Data()}),defaults:defaults,showWindow:false)
        let configuration=WKWebViewConfiguration();configuration.websiteDataStore = .nonPersistent()
        shell.web=FunctionWebView(frame:.zero,configuration:configuration)
        let invocation=Invocation("SLOW","",supportsReadingControls:true);invocation.phase = .interactive
        func state(_ entry:String="root",_ token:String?="root",generation:String?=nil,available:Any=true,open:Any=true) {
            var message:[String:Any]=["kind":"readingState","entryId":entry,"available":available,"open":open]
            message["transitionToken"]=token
            shell.message(message,generation:generation ?? invocation.id)
        }
        for mnemonic in ["HOST","SLOW"] {
            let ungranted=Invocation(mnemonic,"");ungranted.phase = .interactive;shell.active=ungranted
            state(generation:ungranted.id)
            XCTAssertEqual(ungranted.readingFindState,ReadingFindState(),"The mnemonic and current token are not authority")
        }
        shell.active=invocation
        state("elsewhere");state("root",nil);state("root","old");state(generation:"retired");state(available:1);state(open:1)
        state(available:false,open:true)
        XCTAssertEqual(invocation.readingFindState,ReadingFindState())
        state();XCTAssertTrue(invocation.readingFindState.open)
        shell.readingFindHandoff=ReadingFindHandoff(transition:invocation.transition,action:.open)
        NotificationCenter.default.post(name:NSWindow.didResignKeyNotification,object:shell.window)
        XCTAssertNil(shell.readingFindHandoff)
        shell.readingFindHandoff=ReadingFindHandoff(transition:invocation.transition,action:.open)
        shell.pauseFunction()
        XCTAssertNil(shell.readingFindHandoff)
        XCTAssertTrue(invocation.readingFindState.available,"Command focus must still be able to find in a paused reader")
        XCTAssertFalse(shell.dismissReadingFind())
        invocation.ownsInput=true
        shell.message(["kind":"copyReadingText","entryId":"root","transitionToken":"root","id":1,"text":"source"],generation:invocation.id)
        XCTAssertTrue(invocation.admitEntry("child",from:"root",depth:2,kind:"push",token:"child-token"))
        XCTAssertEqual(invocation.readingFindState,ReadingFindState())
        invocation.phase = .interactive
        XCTAssertTrue(invocation.admitEntry("root",from:"child",depth:1,kind:"back",token:"back-token"))
        state();XCTAssertFalse(invocation.readingFindState.available,"Back needs the new token even for the same entry ID")
        state("root","back-token");XCTAssertTrue(invocation.readingFindState.open)
        invocation.didFail(documentAlive:true)
        state("root","back-token");XCTAssertEqual(invocation.readingFindState,ReadingFindState())
    }
}
