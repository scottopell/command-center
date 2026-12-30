import Foundation

// Both native function documents and SDK-local entries spend the same depth budget.
enum RetainedNavigation {
    static let maximumDepth = 4
    static let limitMessage = "Navigation limit reached (4 screens). Go Back before opening another screen."

    static func target(_ message:[String:Any]) -> Command? {
        let fields:Set<String>=["kind","entryId","transitionToken","functionId","tail"]
        guard message.keys.allSatisfy(fields.contains),
              let name=message["functionId"] as? String,name.range(of:"\\A[A-Z][A-Z0-9]{0,31}\\z",options:.regularExpression) != nil,
              let tail=message["tail"] as? String,tail.utf16.count<=4096 else{return nil}
        return Command(mnemonic:name,tail:tail)
    }

    static func canPush(totalDepth:Int) -> Bool { (1..<maximumDepth).contains(totalDepth) }

    static func canRetain(source:Invocation,destination:SDKRuntime.Manifest) -> Bool {
        source.supportsRetainedNavigation && destination.supportsRetainedNavigation
    }

    static func launchURL(_ command:Command,supportsRetainedNavigation:Bool) -> URL {
        var url=URLComponents();url.scheme="commandcenter";url.host="app";url.path="/index.html"
        var query=[URLQueryItem(name:"function",value:command.mnemonic),URLQueryItem(name:"tail",value:command.tail)]
        if supportsRetainedNavigation{query.append(URLQueryItem(name:"retainedNavigation",value:"1"))}
        url.queryItems=query
        // Foundation allows literal plus in queries; URLSearchParams decodes it as a space.
        url.percentEncodedQuery=url.percentEncodedQuery?.replacingOccurrences(of:"+",with:"%2B")
        return url.url!
    }

    // A generation belongs to one document. An attempted reload cannot reuse it.
    static func admitInitialDocument(_ url:URL?,expected:inout URL?) -> Bool {
        guard let initial=expected,initial==url else{return false}
        expected=nil
        return true
    }

    struct TargetRevision:Equatable {
        let packId:String?,functionId:String?,revision:String?,apiEpoch:Int?
        init(_ command:FunctionCatalog.Command) {
            packId=command.packId;functionId=command.id;revision=command.revision;apiEpoch=command.apiEpoch
        }
    }

    enum BackRoute: Equatable { case unavailable, localEntry, retainedDocument }

    static func backRoute(active:Invocation?,hasView:Bool,hasParent:Bool) -> BackRoute {
        guard let active=active,active.phase != .retired,active.navigationHandshake == nil else{return .unavailable}
        if hasView && active.entryDepth>1{return .localEntry}
        return hasParent ? .retainedDocument : .unavailable
    }

    // Preserve a field editor (including its selection) even when pointer Back leaves it.
    static func backInput(pointerResume:Bool,commandFocused:Bool,fieldIsLaunchText:Bool) -> (resume:Bool,replaceCommand:Bool) {
        (pointerResume || !commandFocused, !commandFocused && fieldIsLaunchText)
    }
}

// Retained text can still belong to the departing document after command-focus Back.
struct CommandFieldOwnership {
    private var generation:String?

    mutating func showLaunch(for invocation:Invocation) { generation=invocation.id }
    mutating func userEdited() { generation=nil }
    func showsLaunch(_ text:String,for invocation:Invocation?) -> Bool {
        guard let invocation=invocation else{return false}
        return generation==invocation.id && text==invocation.commandText
    }
}
