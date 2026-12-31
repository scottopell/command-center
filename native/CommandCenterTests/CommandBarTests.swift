import XCTest
import WebKit
@testable import CommandCenter

// Per-test owner fixtures: no application service, private records or external browser calls.
@MainActor final class CommandBarTests: XCTestCase {
    var shell:Shell!
    var opened=[URL]()
    override func setUpWithError() throws {
        shell=Shell(backend:isolatedBackend(),externalOpener:{[weak self] url in self?.opened.append(url);return true})
        try requireForegroundWebKit(shell.window)
    }
    override func tearDownWithError() throws {shell.cancel();shell.collector.flush();try? SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:shell.backend.directory)};shell.window.orderOut(nil);shell=nil;opened=[]}
    func waitFor(_ condition:@escaping()->Bool) async throws {
        let limit=Date().addingTimeInterval(8)
        while !condition(){if Date()>limit{XCTFail("Timed out: \(shell.status.stringValue)");throw NSError(domain:"Timeout",code:1)};try await Task.sleep(nanoseconds:10_000_000)}
    }
    func launch(_ command:String){shell.command.stringValue=command;shell.execute()}
    func js(_ code:String) async throws->Any?{try await shell.web!.evaluateJavaScript(code)}
    func equalJS<T:Equatable>(_ code:String,_ expected:T) async throws {let value=try await js(code) as? T;XCTAssertEqual(value,expected)}
    // REQ-SH-001/002/003/004: retained launch text is independent of handoff and explicit discovery.
    func testRetainedCommandAndInlineDiscoveryPreserveFunctionInput() async throws {
        XCTAssertEqual(shell.command.stringValue,"");XCTAssertNil(shell.command.placeholderAttributedString)
        shell.autocompleteButton.performClick(nil)
        XCTAssertTrue(shell.commandFocused);XCTAssertFalse(shell.suggestionPanel.isHidden)
        XCTAssertEqual(shell.suggestionMatches.count,shell.entries.count)
        shell.autocompleteButton.performClick(nil);XCTAssertTrue(shell.suggestionPanel.isHidden)
        launch("  slow 0 NAV  ")
        XCTAssertEqual(shell.command.stringValue,"SLOW 0 NAV")
        shell.append("buffered title");shell.tab();shell.append("buffered body")
        try await waitFor({self.shell.active?.phase == .interactive})
        try await equalJS("document.querySelector('[name=title]').value","buffered title")
        try await equalJS("document.querySelector('[name=body]').value","buffered body")
        XCTAssertEqual(shell.command.stringValue,"SLOW 0 NAV");XCTAssertNil(shell.command.placeholderAttributedString)
        let generation=shell.active!.id
        shell.escape();XCTAssertEqual(shell.active?.id,generation)
        XCTAssertEqual(shell.command.currentEditor()?.selectedRange,NSRange(location:0,length:10))
        XCTAssertTrue(shell.suggestionPanel.isHidden)
        let editor=shell.command.currentEditor() as! NSTextView
        XCTAssertTrue(shell.control(shell.command,textView:editor,doCommandBy:#selector(NSResponder.insertTab(_:))))
        XCTAssertFalse(shell.commandFocused);XCTAssertEqual(shell.active?.id,generation)
        shell.focusCommand()
        shell.autocompleteButton.performClick(nil)
        XCTAssertEqual(shell.command.stringValue,"SLOW 0 NAV")
        XCTAssertFalse(shell.suggestionPanel.isHidden);XCTAssertEqual(shell.suggestionMatches.count,shell.entries.count)
        let task=shell.suggestions.arrangedSubviews.compactMap{$0 as? NSButton}.first{$0.identifier?.rawValue=="SLOW"}!
        task.performClick(nil);try await waitFor({self.shell.active?.phase == .interactive})
        XCTAssertEqual(shell.active?.mnemonic,"SLOW");XCTAssertEqual(shell.command.stringValue,"SLOW")
        XCTAssertTrue(shell.suggestionPanel.isHidden)
        shell.focusCommand();shell.command.stringValue="DRAFT COMMAND";shell.resumeFunction();shell.focusCommand()
        XCTAssertEqual(shell.command.stringValue,"DRAFT COMMAND")
        XCTAssertEqual(shell.command.currentEditor()?.selectedRange,NSRange(location:13,length:0))
        shell.cancel();XCTAssertEqual(shell.command.stringValue,"");XCTAssertNil(shell.command.placeholderAttributedString)
    }
    // REQ-SH-002/003: invalid feedback still clears for correction; the button does not erase it or revive examples.
    func testInlineDiscoveryKeepsInvalidFeedbackUntilEditing() async throws {
        launch("SLOW 0");try await waitFor({self.shell.active?.phase == .interactive})
        let generation=shell.active!.id
        launch("NOT_A_FUNCTION")
        XCTAssertEqual(shell.active?.id,generation);XCTAssertEqual(shell.command.stringValue,"")
        XCTAssertTrue(shell.command.placeholderAttributedString?.string.contains("UNKNOWN FUNCTION")==true)
        shell.autocompleteButton.performClick(nil)
        XCTAssertEqual(shell.command.stringValue,"");XCTAssertFalse(shell.suggestionPanel.isHidden)
        XCTAssertTrue(shell.command.placeholderAttributedString?.string.contains("UNKNOWN FUNCTION")==true)
        shell.command.stringValue="sl";shell.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:shell.command))
        XCTAssertNil(shell.commandError);XCTAssertNil(shell.command.placeholderAttributedString)
        XCTAssertEqual(shell.command.stringValue,"SL");XCTAssertEqual(shell.suggestionMatches,["SLOW"])
        shell.autocompleteButton.performClick(nil);XCTAssertEqual(shell.command.stringValue,"SL")
        XCTAssertEqual(shell.suggestionMatches.count,shell.entries.count)
    }

    func shortcut(_ mnemonic:String)->NSButton? {
        shell.functionToolbar.subviews.compactMap{$0 as? NSButton}.first{$0.identifier?.rawValue=="function:"+mnemonic}
    }
    // REQ-SH-017/018: home shortcuts launch through ordinary admission; command focus doesn't show them.
    func testLauncherIsOnlyShownWithoutAnInvocation() async throws {
        XCTAssertFalse(shell.functionToolbar.isHidden);XCTAssertTrue(shell.functionChrome.isHidden)
        shell.command.stringValue="DRQS A 42"
        try XCTUnwrap(shortcut("SLOW")).performClick(nil)
        XCTAssertEqual(shell.active?.mnemonic,"SLOW");XCTAssertEqual(shell.active?.tail,"")
        XCTAssertEqual(shell.command.stringValue,"SLOW");shell.append("fresh input")
        XCTAssertTrue(shell.functionToolbar.isHidden);XCTAssertFalse(shell.functionChrome.isHidden)
        try await waitFor{self.shell.active?.phase == .interactive}
        try await equalJS("document.querySelector('[name=title]').value","fresh input")
        shell.focusCommand();shell.command.stringValue="EDITED COMMAND"
        XCTAssertTrue(shell.functionToolbar.isHidden);XCTAssertEqual(shell.functionChrome.mnemonic.stringValue,"SLOW")
        shell.escape();XCTAssertNil(shell.active)
        XCTAssertFalse(shell.functionToolbar.isHidden);XCTAssertTrue(shell.functionChrome.isHidden)
        launch("SLOW 0 FAIL");try await waitFor{self.shell.active?.phase == .error}
        XCTAssertTrue(shell.functionToolbar.isHidden);XCTAssertFalse(shell.functionChrome.isHidden)
        XCTAssertEqual(shell.functionChrome.mnemonic.stringValue,"SLOW");XCTAssertFalse(shell.backButton.isEnabled)
    }

    // REQ-SH-017: every shortcut remains reachable on small windows, with one launch action.
    func testToolbarOverflowPreservesCatalogOrderAndLaunchesHiddenFunction() throws {
        let toolbar=FunctionToolbar(frame:NSRect(x:0,y:0,width:380,height:34))
        let functions=(0..<30).map{("FN\($0)","Fixture function \($0)")}
        var launched=[String]();toolbar.onLaunch={launched.append($0)};toolbar.setFunctions(functions)
        toolbar.layoutSubtreeIfNeeded()
        let buttons=toolbar.subviews.compactMap{$0 as? NSButton}.filter{$0.identifier?.rawValue.hasPrefix("function:")==true}
        let visible=buttons.filter{!$0.isHidden}.map{$0.title}
        let menu=try XCTUnwrap(toolbar.overflowButton.menu)
        let hidden=menu.items.compactMap{$0.representedObject as? String}
        XCTAssertFalse(toolbar.overflowButton.isHidden);XCTAssertEqual(visible+hidden,functions.map{$0.0})
        XCTAssertLessThanOrEqual(toolbar.overflowButton.frame.maxX,toolbar.managementButton.frame.minX-4)
        for button in buttons where !button.isHidden {XCTAssertLessThanOrEqual(button.frame.maxX,toolbar.overflowButton.frame.minX-4)}
        let last=try XCTUnwrap(menu.items.last)
        menu.performActionForItem(at:menu.index(of:last));XCTAssertEqual(launched,["FN29"])
        toolbar.setFrameSize(NSSize(width:3000,height:34));toolbar.needsLayout=true;toolbar.layoutSubtreeIfNeeded()
        XCTAssertTrue(toolbar.overflowButton.isHidden);XCTAssertTrue(buttons.allSatisfy{!$0.isHidden})
        toolbar.setFunctions(functions);XCTAssertTrue(toolbar.subviews.contains{$0===buttons[0]})
    }

    // REQ-SH-017, REQ-PK-007: catalog publication changes shortcuts, not an open invocation or command draft.
    func testToolbarCatalogRefreshPreservesFocusAndCommandDraft() async throws {
        launch("SLOW 0");try await waitFor{self.shell.active?.phase == .interactive}
        shell.focusCommand();shell.command.stringValue="DRQS A 42";let invocation=shell.active!.id
        let directory=shell.backend.directory.appendingPathComponent("packs")
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
        let cache=directory.appendingPathComponent("catalog.json")
        let command:[String:Any]=["mnemonic":"NOTES","title":"Personal notes","packId":"example.notes","webDirectory":directory.appendingPathComponent("builds/fixture/functions/notes/web").path]
        try JSONSerialization.data(withJSONObject:["commands":[command],"localSourceOrigins":[]]).write(to:cache)
        shell.reloadCatalog();XCTAssertNotNil(shortcut("NOTES"));XCTAssertTrue(shell.commandFocused)
        XCTAssertEqual(shell.command.stringValue,"DRQS A 42");XCTAssertEqual(shell.active?.id,invocation)
        XCTAssertTrue(shell.functionToolbar.isHidden);XCTAssertEqual(shell.functionChrome.mnemonic.stringValue,"SLOW")
        try JSONSerialization.data(withJSONObject:["commands":[],"localSourceOrigins":[]]).write(to:cache)
        shell.reloadCatalog();XCTAssertNil(shortcut("NOTES"));XCTAssertEqual(shell.active?.id,invocation)
    }

}

// These geometry assertions need AppKit layout, not function rendering.
@MainActor final class ShellLayoutTests:XCTestCase {
    // REQ-SH-001/017/018, REQ-NV-012: constant command width; no gap before content or the browser.
    func testCommandAndControlRowAlignmentAtSupportedWidths() throws {
        let shell=Shell(backend:isolatedBackend());defer{shell.cancel();shell.collector.flush();shell.window.orderOut(nil);try? SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:shell.backend.directory)}}
        let base=try XCTUnwrap(shell.window.contentView),chrome=shell.functionChrome
        XCTAssertEqual(chrome.back.imagePosition,.imageOnly);XCTAssertNotNil(chrome.back.image)
        XCTAssertEqual(chrome.back.accessibilityLabel(),"Back");XCTAssertEqual(chrome.back.toolTip,"Back · ⌘[")
        func alignment(_ view:NSView)->NSRect {base.convert(view.alignmentRect(forFrame:view.frame),from:view.superview)}
        for width:CGFloat in [930,1280] {
            shell.window.setContentSize(NSSize(width:width,height:850))
            shell.active=nil;shell.updateBackControl();shell.showCommandError("MISSING",message:"Update required: the local SDK runtime is unavailable or incompatible. Reinstall CommandCenter and its service.")
            base.layoutSubtreeIfNeeded()
            let idle=alignment(shell.commandFrame)
            XCTAssertEqual(idle.width,width-24,accuracy:2)
            XCTAssertEqual(chrome.frame.height,0,accuracy:1)
            XCTAssertFalse(chrome.previous.isEnabled);XCTAssertFalse(chrome.next.isEnabled)
            XCTAssertEqual(shell.content.frame.maxY,shell.functionToolbar.frame.minY,accuracy:1)
            shell.clearCommandError()
            for siblings in [false,true] {
                let invocation=Invocation("SLOW","");invocation.phase = .interactive
                if siblings{XCTAssertTrue(invocation.admitEntry("child",from:"root",depth:2,kind:"push"));invocation.phase = .interactive;invocation.siblingIndex=2;invocation.siblingCount=3}
                invocation.setEntryContext(String(repeating:"Long context ",count:20))
                shell.active=invocation;shell.updateBackControl();base.layoutSubtreeIfNeeded()
                let input=alignment(shell.commandFrame),back=alignment(shell.backButton)
                XCTAssertEqual(input.minX,idle.minX,accuracy:1);XCTAssertEqual(input.width,idle.width,accuracy:1)
                XCTAssertLessThan(back.midY,input.midY);XCTAssertEqual(back.midY,chrome.frame.midY,accuracy:1)
                XCTAssertLessThan(back.maxX,alignment(chrome.mnemonic).minX)
                XCTAssertEqual(shell.functionToolbar.frame.height,0,accuracy:1)
                XCTAssertEqual(shell.content.frame.maxY,chrome.frame.minY,accuracy:1)
                XCTAssertEqual(shell.browserPanel.frame.maxY,chrome.frame.minY,accuracy:1)
                XCTAssertEqual(shell.browserDivider.frame.maxY,chrome.frame.minY,accuracy:1)
                if siblings {
                    XCTAssertLessThan(alignment(chrome.previous).maxX,alignment(chrome.position).minX)
                    XCTAssertLessThan(alignment(chrome.position).maxX,alignment(chrome.next).minX)
                }
            }
        }
    }
}
