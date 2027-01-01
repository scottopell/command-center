import CoreFoundation
import Foundation

struct ReadingFindState: Equatable {
    var available=false
    var open=false

    init() {}

    init?(_ message:[String:Any]) {
        guard let available=message["available"] as? NSNumber,CFGetTypeID(available)==CFBooleanGetTypeID(),
              let open=message["open"] as? NSNumber,CFGetTypeID(open)==CFBooleanGetTypeID(),
              available.boolValue || !open.boolValue else{return nil}
        self.available=available.boolValue;self.open=open.boolValue
    }
}

// REQ-SH-004/005/007/008/011/014: state has one authority and focus-dependent cancellation.
struct PendingText: Equatable {
    private(set) var segments = [""]
    var isEmpty: Bool { segments == [""] }
    mutating func append(_ text: String) { segments[segments.count - 1] += text }
    mutating func tab() { segments.append("") }
    @discardableResult mutating func backspace() -> Bool {
        guard !segments[segments.count - 1].isEmpty else { return false }
        segments[segments.count - 1].removeLast(); return true
    }
    mutating func take() -> [String] { let result = segments; segments = [""]; return result }
}
enum Phase: String { case resolving, draining, interactive, error, retired }
struct NavigationHandshake: Equatable {
    enum Kind { case cover, back }
    let kind:Kind
    private let id=UUID()
}

// A retained document can make a new transition without getting a new generation or entry ID.
struct EntryTransition: Equatable {
    let generation: String
    let entry: String
    let token: String
}

struct ScreenRefreshState {
    var available=false
    var busy=false
    var requestToken:Int?
}

final class Invocation {
    let id = UUID().uuidString
    let mnemonic: String
    let tail: String
    let commandText: String
    let started:Double
    private(set) var transitionToken="root"
    private var requiresTransitionToken=false
    let contracts:[String:FunctionCatalog.Command]
    var apiEpoch:Int?
    var runtimeFingerprint:String?
    let supportsRetainedNavigation:Bool
    let supportsReadingControls:Bool
    var measurement:TransitionMeasurement?
    var phase = Phase.resolving
    var ownsInput = true
    var viewReady = false
    var inFlight = false
    private(set) var navigationHandshake: NavigationHandshake?
    var focused = false
    var pending = PendingText()
    private var entryContexts=[String:String]()
    var entryContext:String {entryContexts[entryID] ?? ""}
    func setEntryContext(_ context:String) {entryContexts[entryID]=context}
    var readingFindState=ReadingFindState()

    private(set) var refreshState=ScreenRefreshState()
    private(set) var latestRefreshRequestToken=0
    var canRefresh:Bool {allowsMutation && refreshState.requestToken != nil}
    func setRefreshState(_ state:ScreenRefreshState) {
        if let token=state.requestToken {
            // Grants increase for the lifetime of the document, including Back and reveal.
            guard token>latestRefreshRequestToken else{return}
            latestRefreshRequestToken=token
        }
        refreshState=state
        if !ownsInput {revokeRefreshGrant()}
    }
    func revokeRefreshGrant() {refreshState.requestToken=nil}
    func consumeRefreshGrant() -> Int? {
        guard canRefresh,let token=refreshState.requestToken else{return nil}
        revokeRefreshGrant()
        return token
    }
    var siblingIndex = 0, siblingCount = 0
    private(set) var entryStack = ["root"]
    var entryID: String { entryStack.last! }
    var entryDepth: Int { entryStack.count }
    var transition: EntryTransition { EntryTransition(generation:id,entry:entryID,token:transitionToken) }
    init(_ mnemonic: String, _ tail: String, commandText:String? = nil,started:Double=ProcessInfo.processInfo.systemUptime,commands:[FunctionCatalog.Command]=[],supportsRetainedNavigation:Bool=false,supportsReadingControls:Bool=false) {
        self.contracts=Dictionary(uniqueKeysWithValues:commands.map{($0.mnemonic,$0)})
        self.mnemonic=mnemonic;self.tail=tail;self.started=started
        self.commandText=commandText ?? (mnemonic + (tail.isEmpty ? "" : " " + tail))
        self.supportsRetainedNavigation=supportsRetainedNavigation
        self.supportsReadingControls=supportsReadingControls
    }
    func retire() { measurement?.finish("canceled");phase = .retired; ownsInput = false; pending = PendingText();navigationHandshake=nil;refreshState=ScreenRefreshState();readingFindState=ReadingFindState() }
    var allowsMutation: Bool { phase == .interactive && ownsInput && navigationHandshake == nil }
    var canCaptureInput: Bool {
        guard ownsInput else{return false}
        // Back has no new target until the pop is admitted. Do not capture against
        // the departing entry or leave a buffer behind if JavaScript declines it.
        if navigationHandshake?.kind == .back{return false}
        return phase == .resolving || phase == .draining || navigationHandshake?.kind == .cover
    }
    func isAwaiting(_ request:NavigationHandshake,at transition:EntryTransition) -> Bool {
        phase != .retired && self.transition==transition && navigationHandshake==request
    }
    func matchesDisplay(entry:Any?,token:Any?) -> Bool {
        guard phase != .retired,(entry as? String)==entryID else{return false}
        // Legacy epoch-1 messages may omit the token. A document that supported
        // cover/reveal always has one and may not revive a tokenless UI callback.
        return (token==nil && !requiresTransitionToken) || (token as? String)==transitionToken
    }
    func prepareReveal(_ token:String) {
        requiresTransitionToken=true
        prepareTransition(token)
    }
    func beginNavigation(_ kind:NavigationHandshake.Kind) -> NavigationHandshake? {
        guard supportsRetainedNavigation,phase != .retired,navigationHandshake == nil else{return nil}
        switch kind {
        case .cover: guard allowsMutation,!inFlight else{return nil}
        case .back: guard entryDepth>1 else{return nil}
        }
        let request=NavigationHandshake(kind:kind)
        navigationHandshake=request
        return request
    }
    @discardableResult func finishNavigation(_ request:NavigationHandshake) -> Bool {
        guard navigationHandshake==request else{return false}
        navigationHandshake=nil
        return true
    }
    func didFail(documentAlive:Bool) {
        phase = .error;inFlight=false;viewReady=false;focused=false;pending=PendingText()
        readingFindState=ReadingFindState()
        refreshState=ScreenRefreshState()
        // A live child can fail between native requesting Back and receiving the
        // SDK's Back admission message. The pop still belongs to that request.
        if !documentAlive || navigationHandshake?.kind != .back{navigationHandshake=nil}
    }
    private func prepareTransition(_ token:String) {
        transitionToken=token
        readingFindState=ReadingFindState()
        refreshState=ScreenRefreshState()
        phase = .resolving;viewReady=false;inFlight=false;focused=false;pending=PendingText();navigationHandshake=nil
    }
    // REQ-NV-002/006/007: admission replaces UI/capture authority before JS loads.
    @discardableResult func admitEntry(_ id:String, from:String, depth:Int, kind:String, token:String="root", coveredDepth:Int=0) -> Bool {
        guard phase != .retired,navigationHandshake?.kind != .cover,from == entryID,!id.isEmpty,id.utf8.count <= 128,
              (1...RetainedNavigation.maximumDepth).contains(depth),
              (0...(RetainedNavigation.maximumDepth-depth)).contains(coveredDepth) else { return false }
        switch kind {
        case "push":
            guard allowsMutation, depth == entryDepth + 1, !entryStack.contains(id) else{return false}
            entryStack.append(id)
        case "replace":
            guard allowsMutation, depth == entryDepth, !entryStack.contains(id) else{return false}
            entryContexts.removeValue(forKey:entryID)
            entryStack[entryStack.count - 1] = id
        case "back":
            // Old SDKs post Back but return undefined. There is no separate acknowledgment.
            guard !supportsRetainedNavigation || navigationHandshake?.kind == .back else{return false}
            guard entryDepth > 1, depth == entryDepth - 1, entryStack[entryStack.count - 2] == id else{return false}
            entryContexts.removeValue(forKey:entryID)
            entryStack.removeLast()
        default: return false
        }
        siblingIndex=0;siblingCount=0
        prepareTransition(token)
        return true
    }
}
struct Command {
    let mnemonic: String
    let tail: String
    init(mnemonic:String,tail:String) { self.mnemonic=mnemonic; self.tail=tail }
    init?(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let split = trimmed.firstIndex(where: { $0.isWhitespace }) ?? trimmed.endIndex
        mnemonic = String(trimmed[..<split]).uppercased()
        tail = String(trimmed[split...].drop(while: { $0.isWhitespace }))
    }
}
