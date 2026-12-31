// From the repo root (no AppKit, app bundle, service, or installed catalog):
// scratch=$(mktemp -d); trap 'rm -rf "$scratch"' EXIT
// swiftc -swift-version 5 native/CommandCenter/{Diagnostics,FunctionCatalog,InstallationLifecycle,Invocation,RetainedNavigation,SDKRuntime,SDKRuntimeCache}.swift \
//   scripts/test-retained-navigation.swift -o "$scratch/test" && "$scratch/test"
import Foundation

@main struct RetainedNavigationPolicyTests {
    static func expect(_ condition: @autoclosure () -> Bool, _ message: String, line: UInt = #line) {
        precondition(condition(), "Line \(line): \(message)")
    }

    static func command(_ name: String, revision: String = "original", owner: String = "fixture.pack", id: String? = nil,
                        epoch: Int = 1, unavailable: String? = nil) -> FunctionCatalog.Command {
        .init(mnemonic: name, title: name, id: id ?? name.lowercased(), packId: owner, revision: revision,
              apiEpoch: epoch, checkedWith: nil, unavailableReason: unavailable, uiDirectory: nil,
              webDirectory: nil, operations: ["read": false, "save": true])
    }

    // REQ-NV-013: the bridge accepts only a mnemonic and exact bounded tail.
    static func targetsAndDocuments() {
        func target(_ name: Any, _ tail: Any, extra: [String: Any] = [:]) -> Command? {
            var body: [String: Any] = ["kind": "pushFunction", "entryId": "root", "transitionToken": "root", "functionId": name, "tail": tail]
            body.merge(extra) { _, new in new }
            return RetainedNavigation.target(body)
        }
        let exact = "  'MiXeD' + & = # %2B 🧪\n "
        expect(target("A1", exact)?.tail == exact, "tail retains case and spacing")
        expect(target("A" + String(repeating: "X", count: 31), "") != nil, "32-character mnemonic")
        expect(target("A", String(repeating: "🧪", count: 2048)) != nil, "4,096 UTF-16 units")
        expect(target("A", String(repeating: "🧪", count: 2048) + "x") == nil, "oversize UTF-16 tail")
        for malformed in ["", "1A", "a", "A_A", "A\n", "Á", String(repeating: "A", count: 33)] {
            expect(target(malformed, "") == nil, "invalid public mnemonic: \(malformed.debugDescription)")
        }
        expect(target("A", 123) == nil, "non-string tail")
        for key in ["packId", "collection", "revision", "route"] {
            expect(target("A", "", extra: [key: "unauthorized option"]) == nil, "forbidden target field: \(key)")
        }
        let first = command("A")
        for changed in [command("A", revision: "new"), command("A", owner: "other.pack"), command("A", id: "new-id"), command("A", epoch: 2)] {
            expect(RetainedNavigation.TargetRevision(first) != RetainedNavigation.TargetRevision(changed), "cover must not retarget")
        }
        let url = RetainedNavigation.launchURL(target("A1", exact)!, supportsRetainedNavigation: true)
        func formQuery(_ url: URL) -> [String: String] {
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)!.percentEncodedQuery!
            func decode(_ field: Substring) -> String {
                field.replacingOccurrences(of: "+", with: " ").removingPercentEncoding!
            }
            return Dictionary(uniqueKeysWithValues: query.split(separator: "&").map {
                let pair = $0.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                return (decode(pair[0]), decode(pair[1]))
            })
        }
        expect(formQuery(url) == ["function": "A1", "tail": exact, "retainedNavigation": "1"], "browser form decoding preserves exact tail and capability flag")
        let legacyURL = RetainedNavigation.launchURL(target("A1", exact)!, supportsRetainedNavigation: false)
        expect(formQuery(legacyURL) == ["function": "A1", "tail": exact], "legacy URL preserves exact tail without advertising capability")
        var initial: URL? = url
        expect(!RetainedNavigation.admitInitialDocument(nil, expected: &initial), "no empty URL")
        expect(!RetainedNavigation.admitInitialDocument(URL(string: "commandcenter://app/other.html"), expected: &initial), "no replacement document")
        expect(RetainedNavigation.admitInitialDocument(url, expected: &initial), "one matching initial load")
        expect(!RetainedNavigation.admitInitialDocument(url, expected: &initial), "no second load with the same generation")
    }

    static func runtimeCompatibility() throws {
        func manifest(_ capability: String) throws -> SDKRuntime.Manifest {
            let json = "{\"apiEpoch\":1,\"fingerprint\":\"fixture\",\"imports\":{}" + capability + "}"
            return try JSONDecoder().decode(SDKRuntime.Manifest.self, from: Data(json.utf8))
        }
        let legacy = try manifest(""), disabled = try manifest(",\"retainedNavigation\":false"), current = try manifest(",\"retainedNavigation\":true")
        expect(legacy.apiEpoch == current.apiEpoch && legacy.retainedNavigation == nil, "the capability is optional within epoch 1")
        let oldSource = Invocation("OLD", "", supportsRetainedNavigation: legacy.supportsRetainedNavigation)
        let newSource = Invocation("NEW", "", supportsRetainedNavigation: current.supportsRetainedNavigation)
        expect(!RetainedNavigation.canRetain(source: oldSource, destination: current), "a newly selected runtime cannot upgrade the pinned source")
        expect(RetainedNavigation.canRetain(source: newSource, destination: current), "both ends can retain")
        expect(!RetainedNavigation.canRetain(source: newSource, destination: legacy), "a runtime downgrade during cover cannot launch a legacy document")
        expect(!RetainedNavigation.canRetain(source: newSource, destination: disabled), "explicit false also refuses retained push")
        expect(newSource.supportsRetainedNavigation, "the pinned source can still reveal after a downgrade")
        oldSource.phase = .interactive
        expect(oldSource.admitEntry("detail", from: "root", depth: 2, kind: "push", token: "detail-token"), "legacy local navigation still works")
        expect(oldSource.beginNavigation(.back) == nil, "legacy back() returns no acknowledgment, so native must not lock waiting for one")
        expect(oldSource.matchesDisplay(entry: "detail", token: nil), "legacy entryRequest omits the source token")
        expect(!oldSource.admitEntry("other", from: "detail", depth: 1, kind: "back"), "legacy Back still validates its parent")
        expect(oldSource.admitEntry("root", from: "detail", depth: 1, kind: "back", token: "return-token"), "legacy Back message is admitted without an acknowledgment, even after the callback")
    }

    // REQ-NV-002/003/006/007: one depth budget and one Back path; stale callbacks cannot affect a new display.
    static func stackAndRaces() {
        let source = Invocation("SOURCE", "exact tail", supportsRetainedNavigation: true)
        source.phase = .interactive
        expect(source.admitEntry("detail", from: "root", depth: 2, kind: "push", token: "detail-token"), "source detail")
        source.phase = .interactive
        let beforeCover = source.transition
        let cover = source.beginNavigation(.cover)!
        expect(source.isAwaiting(cover, at: beforeCover) && !source.allowsMutation && source.canCaptureInput, "cover revokes UI authority and accepts destination input")
        source.ownsInput = false
        expect(!source.canCaptureInput, "command focus during cover releases capture")
        expect(source.beginNavigation(.back) == nil, "cover serializes Back")
        expect(!source.admitEntry("root", from: "detail", depth: 1, kind: "back"), "local Back cannot race cover")
        expect(source.finishNavigation(cover), "cover acknowledgement")

        let child = Invocation("CHILD", "", supportsRetainedNavigation: true)
        let coveredDepth = source.entryDepth
        expect(RetainedNavigation.canPush(totalDepth: coveredDepth + child.entryDepth), "third screen may push a fourth")
        child.phase = .interactive
        expect(child.admitEntry("local", from: "root", depth: 2, kind: "push", token: "local-token", coveredDepth: coveredDepth), "mixed fourth")
        child.phase = .interactive
        expect(!RetainedNavigation.canPush(totalDepth: coveredDepth + child.entryDepth), "cross-document fifth refused")
        expect(!child.admitEntry("fifth", from: "local", depth: 3, kind: "push", coveredDepth: coveredDepth), "local fifth refused")
        expect(child.admitEntry("replacement", from: "local", depth: 2, kind: "replace", token: "replacement-token", coveredDepth: coveredDepth), "replace at ceiling")
        expect(RetainedNavigation.backRoute(active: child, hasView: true, hasParent: true) == .localEntry, "local Back wins while loading")
        child.pending.append("departing input")
        let oldDisplay = child.transition
        expect(!child.admitEntry("root", from: "replacement", depth: 1, kind: "back", coveredDepth: coveredDepth), "new runtime needs a native Back request")
        let refused = child.beginNavigation(.back)!
        expect(!child.canCaptureInput && !child.allowsMutation, "Back captures nothing before admission")
        expect(child.finishNavigation(refused) && child.canCaptureInput && !child.pending.isEmpty, "declined Back restores existing child buffer")
        let back = child.beginNavigation(.back)!
        expect(!child.finishNavigation(refused), "stale refusal cannot unlock a new Back")
        child.didFail(documentAlive: true)
        expect(child.isAwaiting(back, at: oldDisplay), "child failure leaves in-flight Back valid")
        expect(!child.admitEntry("other", from: "replacement", depth: 1, kind: "back", coveredDepth: coveredDepth), "Back cannot choose an arbitrary target")
        expect(child.admitEntry("root", from: "replacement", depth: 1, kind: "back", token: "return-token", coveredDepth: coveredDepth), "Back is valid from error")
        expect(child.pending.isEmpty && !child.allowsMutation && !child.isAwaiting(back, at: oldDisplay), "admit drops old buffer and callbacks")
        expect(RetainedNavigation.backRoute(active: child, hasView: true, hasParent: true) == .retainedDocument, "Back leaves child root")
        expect(RetainedNavigation.backRoute(active: child, hasView: true, hasParent: false) == .unavailable, "Back never cancels at the journey root")

        child.phase = .interactive
        expect(child.admitEntry("lost", from: "root", depth: 2, kind: "push", coveredDepth: coveredDepth), "local entry before process loss")
        let lostBack = child.beginNavigation(.back)!
        child.didFail(documentAlive: false)
        expect(!child.finishNavigation(lostBack), "termination unlocks Back")
        expect(RetainedNavigation.backRoute(active: child, hasView: false, hasParent: true) == .retainedDocument, "lost local states fall through")
        child.retire()
        expect(child.beginNavigation(.back) == nil && !child.matchesDisplay(entry: "lost", token: "root"), "retirement revokes authority")

        let unpopped = source.entryStack
        expect(source.matchesDisplay(entry: "detail", token: beforeCover.token), "source still owns the same display before reveal")
        source.prepareReveal("reveal-token")
        expect(source.id == beforeCover.generation && source.entryStack == unpopped, "reveal retains document and local stack")
        expect(!source.isAwaiting(cover, at: beforeCover) && !source.matchesDisplay(entry: "detail", token: beforeCover.token), "old display callbacks cannot reenter")
        expect(!source.matchesDisplay(entry: "detail", token: nil) && source.matchesDisplay(entry: "detail", token: "reveal-token"), "reveal requires current authority token")
        expect(!source.ownsInput && !source.canCaptureInput, "reveal itself does not take command focus")
    }

    // REQ-SH-002 and REQ-NV-007: preserved launch text is not necessarily the new active document's launch.
    static func commandAndBackFocus() {
        let first = Invocation("SLOW", "")
        let second = Invocation("SLOW", "")
        var field = CommandFieldOwnership()
        field.showLaunch(for: first)
        expect(field.showsLaunch("SLOW", for: first) && !field.showsLaunch("SLOW", for: second), "ownership is not inferred from string equality")
        expect(!field.showsLaunch("edited", for: first), "command value must also match")
        field.userEdited()
        expect(!field.showsLaunch("SLOW", for: first), "an edit back to the exact text is still an edit")
        for pointer in [true, false] {
            let focused = RetainedNavigation.backInput(pointerResume: pointer, commandFocused: true, fieldIsLaunchText: true)
            expect(focused.resume == pointer && !focused.replaceCommand, "command-focus Back keeps text and only pointer resumes")
            let launch = RetainedNavigation.backInput(pointerResume: pointer, commandFocused: false, fieldIsLaunchText: true)
            expect(launch.resume && launch.replaceCommand, "unfocused unchanged launch follows Back")
            let draft = RetainedNavigation.backInput(pointerResume: pointer, commandFocused: false, fieldIsLaunchText: false)
            expect(draft.resume && !draft.replaceCommand, "unfocused draft survives")
        }
    }

    // REQ-NV-014/PK-008: any changed retained provider clears the history; only the original root identity can restart.
    static func installations() {
        let root = command("ROOT"), leaf = command("LEAF"), other = command("OTHER")
        let pinned = [root, leaf, other]
        let journey = [Invocation("ROOT", "discard this tail", commands: pinned), Invocation("LEAF", "", commands: pinned)]
        func effect(_ commands: [FunctionCatalog.Command], epoch: Int = 1) -> InstallationLifecycle.Effect {
            InstallationLifecycle.journeyEffect(for: journey, catalog: .init(commands: commands, localSourceOrigins: [], apiEpoch: epoch), supportedEpoch: 1)
        }
        expect(effect(pinned) == .unchanged, "unchanged published catalog")
        expect(effect([root, leaf, command("OTHER", revision: "unrelated")]) == .unchanged, "unrelated update")
        expect(effect([root, command("LEAF", revision: "new")]) == .relaunch("ROOT"), "changed child restarts only the root")
        expect(effect([root]) == .relaunch("ROOT"), "removed child restarts the root")
        expect(effect([root, command("LEAF", owner: "other.pack")]) == .relaunch("ROOT"), "reassigned child restarts only the root")
        expect(effect([command("ROOT", revision: "new"), leaf]) == .relaunch("ROOT"), "changed covered root restarts at its bare mnemonic")
        for changedRoot in [command("ROOT", owner: "new.owner"), command("ROOT", id: "new-id"), command("ROOT", epoch: 2), command("ROOT", unavailable: "disabled")] {
            expect(effect([changedRoot, leaf]) == .cancel, "cannot restart removed or incompatible original provider")
        }
        expect(effect([leaf]) == .cancel && effect(pinned, epoch: 2) == .cancel, "missing root and incompatible catalog cancel")
        let threeDocuments = journey + [Invocation("OTHER", "", commands: pinned)]
        let middleRemoved = FunctionCatalog(commands: [root, other], localSourceOrigins: [], apiEpoch: 1)
        expect(InstallationLifecycle.journeyEffect(for: threeDocuments, catalog: middleRemoved, supportedEpoch: 1) == .relaunch("ROOT"),
               "removing a covered middle provider restarts the root even when both endpoints are unchanged")
        expect(journey[0].contracts["ROOT"]?.revision == "original" && journey[0].tail == "discard this tail", "reconciliation does not rewrite old launch contracts")
    }

    static func main() throws {
        targetsAndDocuments()
        try runtimeCompatibility()
        stackAndRaces()
        commandAndBackFocus()
        installations()
        print("PASS retained navigation policy (Foundation; no AppKit/WebKit session)")
    }
}
