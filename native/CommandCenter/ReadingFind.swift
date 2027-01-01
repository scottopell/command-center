import AppKit
import CoreFoundation
import WebKit

enum ReadingFindAction: String {
    case open,next,previous,dismiss

    static func shortcut(_ event:NSEvent) -> Self? {
        switch (event.modifierFlags.intersection([.command,.shift,.control,.option]),event.charactersIgnoringModifiers?.lowercased()) {
        case (.command,"f"): return .open
        case (.command,"g"): return .next
        case ([.command,.shift],"g"): return .previous
        default: return nil
        }
    }
}

// Only bridge the small gap until WebKit confirms focus. Never feed Find keys to an old DOM editor.
final class ReadingFindHandoff {
    enum Input:Equatable {case key(NSEvent),escape}

    static let maximumEvents=32
    static func delay(for action:ReadingFindAction) -> DispatchTimeInterval {
        // Allow WebKit to settle its responder before opening; Escape still has
        // the shorter deadline because it may need to return to native command.
        .milliseconds(action == .open ? 1000 : 400)
    }
    let id=UUID().uuidString
    let deadline:DispatchTime
    let transition:EntryTransition
    let action:ReadingFindAction
    let supersededOpen:String?
    private(set) var inputs=[Input]()
    private(set) var overflowed=false
    private var escapeCount=0
    private var sawOpenFind:Bool
    var expired:Bool {DispatchTime.now()>=deadline}
    var cancellableOpen:String? {action == .open ? id : supersededOpen}

    init(transition:EntryTransition,action:ReadingFindAction,supersededOpen:String?=nil,findWasOpen:Bool=false,
         deadline:DispatchTime?=nil) {
        self.transition=transition;self.action=action;self.supersededOpen=supersededOpen
        self.deadline=deadline ?? (.now() + Self.delay(for:action))
        sawOpenFind=findWasOpen
    }

    func observeOpenFind() {sawOpenFind=true}

    func recordEscape() {
        escapeCount=min(2,escapeCount+1)
        enqueue(.escape)
    }

    var dismissInputs:[Input] {
        // If the batch was too large, discard every edit, including Return.
        // With no edits to replay, only focus and cancel Escapes can matter.
        overflowed ? Array(repeating:.escape,count:escapeCount) : inputs
    }

    func findConsumedEscape(_ consumed:Bool?) -> Bool {
        // A timeout is indistinguishable from a lost reply. Don't count an
        // Escape against the shell if Find was open or an open was still pending.
        consumed ?? (sawOpenFind || supersededOpen != nil)
    }

    private func enqueue(_ input:Input) {
        guard !overflowed else{return}
        if inputs.count==Self.maximumEvents {overflowed=true;inputs.removeAll()}
        else {inputs.append(input)}
    }

    // Don't send editing commands to whichever editor happens to have focus
    // while we wait to learn whether Find consumed Escape.
    func intercept(_ event:NSEvent) -> Bool {
        let modifiers=event.modifierFlags.intersection([.command,.shift,.control,.option])
        if modifiers.contains(.command),!modifiers.contains(.control) {
            let key=event.charactersIgnoringModifiers?.lowercased() ?? ""
            let navigationOrDelete=[51,115,116,117,119,121,123,124,125,126].contains(event.keyCode)
            guard ["a","c","v","x","z"].contains(key) || navigationOrDelete else{return false}
        }
        let queue:Bool
        if action == .dismiss {
            // Return and editing bindings go through the native field editor,
            // never back into the reader. Leave other app shortcuts alone.
            queue=true
        } else {
            queue = !expired && modifiers.intersection([.command,.control]).isEmpty
                && (event.keyCode==51 || Self.isPrintable(event.characters))
        }
        if queue {enqueue(.key(event))}
        return true
    }

    private static func isPrintable(_ text:String?) -> Bool {
        guard let text,!text.isEmpty else{return false}
        return text.unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) && !(0xF700...0xF8FF).contains($0.value) }
    }
}

enum ReadingTextCopy {
    static let maximumBytes=2*1024*1024

    static func reply(text raw:Any?,write:(String)->Bool) -> [String:Any] {
        func refusal(_ code:String,_ message:String) -> [String:Any] {
            ["ok":false,"error":["code":code,"message":message]]
        }
        guard let text=raw as? String,!text.isEmpty else{return refusal("invalid_text","There is no reading text to copy.")}
        guard text.utf8.count<=maximumBytes else{return refusal("too_large","Reading text exceeds the 2 MiB clipboard limit.")}
        guard write(text) else{return refusal("unavailable","Could not copy reading text to the clipboard.")}
        return ["ok":true,"result":NSNull()]
    }
}

extension Shell {
    var readingKeyWindow:Bool {NSApp.isActive && window.isKeyWindow && window.attachedSheet==nil}

    func physicallyOwnsFunctionKeys(_ invocation:Invocation,in view:FunctionWebView) -> Bool {
        active === invocation && web === view && invocation.allowsMutation
            && readingKeyWindow && window.functionCanOwnFocus && window.functionHasFirstResponder
            && view.keyboardAllowed && !view.isHiddenOrHasHiddenAncestor
    }

    func dismissReadingFind() -> Bool {
        guard let invocation=active,invocation.supportsReadingControls,invocation.readingFindState.available,
              let view=web,physicallyOwnsFunctionKeys(invocation,in:view) else{return false}
        // The inline control can open before its state message arrives. Let the
        // owning DOM consume this Escape or return it to the usual shell action.
        let pending=readingFindHandoff.flatMap{$0.transition == invocation.transition ? $0 : nil}
        if let pending,pending.action == .dismiss {pending.recordEscape()}
        else {readingFind(.dismiss,invocation,in:view)}
        return true
    }

    func handleReadingFindKey(_ event:NSEvent) -> Bool {
        guard readingKeyWindow,let invocation=active,invocation.supportsReadingControls,let view=web,
              invocation.phase == .interactive,invocation.navigationHandshake == nil else{return false}
        let ownsKeys=physicallyOwnsFunctionKeys(invocation,in:view)
        if let handoff=readingFindHandoff,(!ownsKeys || handoff.transition != invocation.transition || !invocation.readingFindState.available) {
            cancelReadingFindHandoff()
        }
        let pending=readingFindHandoff
        if let action=ReadingFindAction.shortcut(event),invocation.readingFindState.available {
            let fromCommand = action == .open && commandFocused
            guard ownsKeys || fromCommand else{return false}
            if action == .open {
                readingFind(.open,invocation,in:view,fromCommand:fromCommand)
            } else if pending == nil {
                view.callAsyncJavaScript("return window.commandCenterHost.readingFind(entry, token, action)",
                    arguments:["entry":invocation.entryID,"token":invocation.transitionToken,"action":action.rawValue],in:nil,in:.page,completionHandler:nil)
            }
            return true
        }
        return pending?.intercept(event)==true
    }

    private func readingFind(_ action:ReadingFindAction,_ invocation:Invocation,in view:FunctionWebView,fromCommand:Bool=false) {
        let transition=invocation.transition
        let pending=readingFindHandoff.flatMap{$0.transition == transition ? $0 : nil}
        if action == .open,let pending {
            // Don't replace queued Escape, even if its timeout is due.
            guard pending.action == .open,pending.expired else{return}
            cancelReadingFindHandoff()
        }
        if fromCommand {
            // Transfer the responder without touching the draft. Activate the DOM and run Find in one JS turn.
            if browserExpanded {setBrowserExpanded(false)}
            invocation.ownsInput=true
            ownInteractiveFunctionInput(invocation,in:view)
            guard physicallyOwnsFunctionKeys(invocation,in:view) else{
                focusCommand();refuse("Find could not take focus. Press ⌘F to retry.");return
            }
        }
        // Escape supersedes the native queue, not the DOM open. Let dismiss run
        // after open so it can close Find and report that it consumed Escape.
        let supersededOpen=action == .dismiss ? pending?.cancellableOpen : nil
        let handoff=ReadingFindHandoff(transition:transition,action:action,supersededOpen:supersededOpen,
            findWasOpen:invocation.readingFindState.open,deadline:readingFindHandoffDelay.map{.now() + $0(action)})
        readingFindHandoff=handoff
        dispatchReadingFind(handoff,invocation,in:view,fromCommand:fromCommand)
        DispatchQueue.main.asyncAfter(deadline:handoff.deadline) { [weak self,weak invocation,weak view,weak handoff] in
            guard let self,let invocation,let view,let handoff else{return}
            self.finishReadingFind(handoff,invocation,in:view,consumed:nil,fromCommand:fromCommand)
        }
    }

    private func dispatchReadingFind(_ handoff:ReadingFindHandoff,_ invocation:Invocation,in view:FunctionWebView,fromCommand:Bool) {
        guard readingFindHandoff === handoff,invocation.transition==handoff.transition,
              physicallyOwnsFunctionKeys(invocation,in:view),!handoff.expired else{return}
        let transition=handoff.transition,action=handoff.action
        let now=DispatchTime.now().uptimeNanoseconds
        let remaining=max(now,handoff.deadline.uptimeNanoseconds)-now
        let expires=Date().timeIntervalSince1970*1000 + Double(remaining)/1_000_000
        // The deadline bounds the native decision and key replay. A delayed dismiss
        // may still close Find if this document and its current entry own input;
        // its late reply cannot change the shell decision or replay keys again.
        view.callAsyncJavaScript("""
            if (action === 'open' && Date.now() >= expires) return null;
            if (!document.hasFocus()) return 'waitingForFocus';
            if (resume) window.commandCenterHost.activate(token);
            return window.commandCenterHost.readingFind(entry, token, action, request);
            """,arguments:["resume":fromCommand,"entry":transition.entry,"token":transition.token,"action":action.rawValue,"request":handoff.id,"expires":expires],in:nil,in:.page) { [weak self,weak invocation,weak view,weak handoff] result in
            guard let self,let invocation,let view,let handoff else{return}
            let consumed:Bool?
            if action == .open,case .success(let value)=result,value as? String == "waitingForFocus",
               self.readingFindHandoff === handoff,!handoff.expired {
                // AppKit can own the first responder before WKWebView reports focus.
                // Retry only that case, and only while this native request still owns input.
                DispatchQueue.main.asyncAfter(deadline:.now() + .milliseconds(16)) { [weak self,weak invocation,weak view,weak handoff] in
                    guard let self,let invocation,let view,let handoff else{return}
                    self.dispatchReadingFind(handoff,invocation,in:view,fromCommand:fromCommand)
                }
                return
            }
            if case .success(let value)=result,let bool=value as? NSNumber,CFGetTypeID(bool)==CFBooleanGetTypeID() {consumed=bool.boolValue}
            else {consumed=nil}
            self.finishReadingFind(handoff,invocation,in:view,consumed:consumed,fromCommand:fromCommand)
        }
    }

    func cancelReadingFindHandoff() {
        guard let handoff=readingFindHandoff else{return}
        readingFindHandoff=nil
        guard let request=handoff.cancellableOpen,active?.transition==handoff.transition,let view=web else{return}
        view.callAsyncJavaScript("window.commandCenterHost?.readingFind(entry, token, 'cancelOpen', request)",
            arguments:["entry":handoff.transition.entry,"token":handoff.transition.token,"request":request],in:nil,in:.page,completionHandler:nil)
    }

    private func finishReadingFind(_ handoff:ReadingFindHandoff,_ invocation:Invocation,in view:FunctionWebView,consumed:Bool?,fromCommand:Bool) {
        guard readingFindHandoff === handoff else{return}
        guard invocation.transition==handoff.transition,invocation.readingFindState.available,
              physicallyOwnsFunctionKeys(invocation,in:view) else{cancelReadingFindHandoff();return}
        if handoff.action == .dismiss {finishReadingDismiss(handoff,invocation,in:view,consumed:consumed);return}
        guard consumed==true,!handoff.expired else{
            cancelReadingFindHandoff()
            if fromCommand {focusCommand()}
            refuse("Find did not receive focus. Press ⌘F to retry.")
            return
        }
        if handoff.overflowed {
            readingFindHandoff=nil
            refuse("Too many keys arrived while opening Find. Retype your search.")
            return
        }
        // Leave the request live during replay so a responder loss or click can
        // invalidate the rest of the batch, even during nested AppKit dispatch.
        defer {if readingFindHandoff === handoff {readingFindHandoff=nil}}
        for case let .key(event) in handoff.inputs {
            guard readingFindHandoff === handoff,invocation.transition==handoff.transition,
                  invocation.readingFindState.available,physicallyOwnsFunctionKeys(invocation,in:view) else{break}
            readingFindReplayEvent=event
            NSApp.sendEvent(event)
            readingFindReplayEvent=nil
        }
    }

    private func finishReadingDismiss(_ handoff:ReadingFindHandoff,_ invocation:Invocation,in view:FunctionWebView,consumed:Bool?) {
        if consumed==nil {cancelReadingFindHandoff()}
        else {readingFindHandoff=nil}
        var inCommand = !handoff.findConsumedEscape(consumed)
        var cancelled=false
        if inCommand {focusCommand()}

        func stillOwnsKeys() -> Bool {
            guard readingKeyWindow,readingFindHandoff==nil else{return false}
            if cancelled {return commandFocused && active==nil && web==nil}
            guard active === invocation,web === view,invocation.transition==handoff.transition else{return false}
            return inCommand ? commandFocused : physicallyOwnsFunctionKeys(invocation,in:view)
        }
        for input in handoff.dismissInputs {
            guard stillOwnsKeys() else{return}
            switch input {
            case .escape:
                if inCommand {cancel();hideSuggestions();cancelled=true}
                else {focusCommand();inCommand=true}
            case .key(let event):
                // Before command focus, leave the restored DOM editor alone.
                // AppKit handles edits and Return. If Return launches a new
                // function, the next ownership check drops the rest of the batch.
                if inCommand {NSApp.sendEvent(event)}
            }
        }
        if handoff.overflowed,inCommand,stillOwnsKeys() {
            refuse("Too many keys arrived while returning to command. Retype your command.")
        }
    }
}
