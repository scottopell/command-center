import XCTest
import WebKit
@testable import CommandCenter

@MainActor final class FunctionChromeTests:XCTestCase {
    func testRefreshStateBelongsToTheCurrentDisplay() throws {
        let shell=Shell(backend:isolatedBackend())
        defer{shell.cancel();shell.collector.flush();shell.window.orderOut(nil);try? SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:shell.backend.directory)}}
        let invocation=Invocation("STRAG",""),button=shell.functionChrome.refresh
        shell.active=invocation;shell.web=FunctionWebView(frame:.zero,configuration:WKWebViewConfiguration());shell.updateBackControl()
        func state(entry:String="root",transition:String?="root",available:Any=true,busy:Any=false,request:Any?=NSNull(),generation:String?=nil) {
            var message:[String:Any]=["kind":"refreshState","entryId":entry,"available":available,"busy":busy]
            message["transitionToken"]=transition;message["requestToken"]=request
            shell.message(message,generation:generation ?? invocation.id)
        }
        XCTAssertTrue(button.isHidden);XCTAssertTrue(button.refusesFirstResponder)
        state(request:1,generation:"retired")
        state(entry:"different",request:1)
        state(transition:nil,request:1)
        state(transition:"stale",request:1)
        state(available:1,request:1)
        state(request:true)
        state(request:nil)
        state(busy:true,request:1)
        XCTAssertTrue(button.isHidden)
        state(available:false);XCTAssertTrue(button.isHidden)
        state(busy:true);XCTAssertFalse(button.isHidden);XCTAssertFalse(button.isEnabled);XCTAssertEqual(button.title,"Refreshing…")
        state();XCTAssertFalse(button.isHidden);XCTAssertFalse(button.isEnabled);XCTAssertEqual(button.title,"Refresh")
        state(request:1);XCTAssertFalse(button.isEnabled,"Loading cannot use a grant")
        invocation.phase = .interactive;shell.updateBackControl();XCTAssertTrue(button.isEnabled)
        XCTAssertEqual(invocation.consumeRefreshGrant(),1);XCTAssertNil(invocation.consumeRefreshGrant())
        state(request:1);XCTAssertFalse(button.isEnabled,"A duplicate state cannot restore a used grant")
        state(request:2);XCTAssertTrue(button.isEnabled)
        shell.pauseFunction();XCTAssertFalse(button.isEnabled)
        invocation.ownsInput=true
        state(request:2);XCTAssertFalse(button.isEnabled,"Returning input cannot reuse the paused grant")
        state(request:3);XCTAssertTrue(button.isEnabled)

        XCTAssertTrue(invocation.admitEntry("detail",from:"root",depth:2,kind:"push",token:"child"))
        shell.updateBackControl();XCTAssertTrue(button.isHidden)
        state(entry:"detail",transition:"child",request:4);XCTAssertFalse(button.isHidden)
        XCTAssertTrue(invocation.admitEntry("root",from:"detail",depth:1,kind:"back",token:"returned"))
        shell.updateBackControl();XCTAssertTrue(button.isHidden)
        state(request:5);XCTAssertTrue(button.isHidden,"Returning to root needs the new transition token")
        invocation.phase = .interactive
        state(transition:"returned",request:5);XCTAssertTrue(button.isEnabled)
        invocation.didFail(documentAlive:true);shell.updateBackControl()
        state(transition:"returned",request:6);XCTAssertTrue(button.isHidden)
    }
}
