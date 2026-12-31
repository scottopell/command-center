import Foundation

// REQ-PK-007/008/014: committed installation state, never a UI action, owns lifetime.
enum InstallationLifecycle {
    enum Effect:Equatable {case unchanged, cancel, relaunch(String)}
    static func effect(for invocation:Invocation?,catalog:FunctionCatalog,supportedEpoch:Int)->Effect {
        guard let invocation=invocation,let launched=invocation.contracts[invocation.mnemonic] else{return .unchanged}
        guard let current=currentProvider(for:invocation,catalog:catalog,supportedEpoch:supportedEpoch) else{return .cancel}
        return current.revision==launched.revision ? .unchanged : .relaunch(invocation.mnemonic)
    }
    // Any affected document clears the history; restart only the original root provider.
    static func journeyEffect(for invocations:[Invocation],catalog:FunctionCatalog,supportedEpoch:Int)->Effect {
        guard let root=invocations.first,invocations.contains(where:{effect(for:$0,catalog:catalog,supportedEpoch:supportedEpoch) != .unchanged}) else{return .unchanged}
        return currentProvider(for:root,catalog:catalog,supportedEpoch:supportedEpoch) == nil ? .cancel : .relaunch(root.mnemonic)
    }
    private static func currentProvider(for invocation:Invocation,catalog:FunctionCatalog,supportedEpoch:Int)->FunctionCatalog.Command? {
        guard let launched=invocation.contracts[invocation.mnemonic],catalog.apiEpoch==supportedEpoch,
              let current=catalog.commands.first(where:{$0.mnemonic==invocation.mnemonic}),
              current.packId==launched.packId,current.id==launched.id,
              current.apiEpoch==supportedEpoch,current.unavailableReason==nil else{return nil}
        return current
    }
}
