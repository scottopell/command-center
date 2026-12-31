import AppKit

// Native host observation, transport and diagnostics; independent of management widgets.

extension Shell {
    func reloadCatalog(reconcile:Bool=true){
        catalog=FunctionCatalog.installed(in:backend.directory,resources:resources);entries=catalog.commands.map{($0.mnemonic,$0.title)}
        do {sdkRuntime=try SDKRuntime.selected(in:backend.directory,descriptor:catalog.runtime,bundled:resources.runtime);runtimeError=nil}
        catch {runtimeError="Update required: the local SDK runtime is unavailable or incompatible. Reinstall CommandCenter and its service."}
        functionToolbar.setFunctions(entries)
        functionToolbar.setActiveFunction(active?.mnemonic)
        if reconcile{reconcileInstallation()}
    }
    var hasNavigationHistory:Bool {
        guard let current=active else{return false}
        return !covered.isEmpty || current.entryDepth>1 || current.navigationHandshake?.kind == .cover
    }
    func journeyUsesPack(_ packID:String)->Bool {
        if let active,active.contracts[active.mnemonic]?.packId == packID{return true}
        return covered.contains {$0.invocation.contracts[$0.invocation.mnemonic]?.packId == packID}
    }
    private func explainNavigationReset(restarted mnemonic:String?=nil) {
        let message=mnemonic.map{"Functions changed. Navigation history cleared; restarted \($0)."}
            ?? "Functions changed. Navigation history cleared."
        showTransientNotice(message,seconds:5)
        management?.showNavigationReset(message)
    }
    func reconcileInstallation() {
        let epoch=resources.runtime.manifest.apiEpoch
        guard let current=active else{return}
        let hasHistory=hasNavigationHistory
        let effect=InstallationLifecycle.journeyEffect(for:covered.map{$0.invocation}+[current],catalog:catalog,supportedEpoch:epoch)
        guard effect != .unchanged else{return}
        let preserveDraft=hasHistory && (commandFocused || !commandShowsLaunch)
        let ownsInput = !hasHistory || !commandFocused
        // Use the same catalog that decided whether the original provider can restart.
        if case .relaunch(let mnemonic)=effect,let target=availableTarget(mnemonic) {
            let acceptedAt=ProcessInfo.processInfo.systemUptime
            retire()
            if !preserveDraft{clearCommandError()}
            launch(Command(mnemonic:mnemonic,tail:""),target:target,submitted:mnemonic,acceptedAt:acceptedAt,ownsInput:ownsInput,replaceCommand:!preserveDraft)
            if hasHistory{explainNavigationReset(restarted:mnemonic)}
        } else {
            cancel(preservingCommand:preserveDraft)
            if hasHistory{explainNavigationReset()}
        }
    }
    func beginMeasurement(_ invocation:Invocation,kind:String,started:Double?=nil){
        #if !RETAINED_NAVIGATION_PROBE
        invocation.measurement?.finish("superseded")
        let definition=invocation.contracts[invocation.mnemonic]
        let trace=TransitionMeasurement(mnemonic:invocation.mnemonic,command:invocation.commandText,kind:kind,token:invocation.transitionToken,packId:definition?.packId ?? "cc.system",functionId:definition?.id ?? invocation.mnemonic.lowercased(),revision:definition?.revision ?? "bundled",collector:collector,foreground:{[weak window] in NSApp.isActive && window?.occlusionState.contains(.visible)==true},started:started)
        trace.context(["appActive":NSApp.isActive,"windowVisible":window.isVisible,"windowOcclusionVisible":window.occlusionState.contains(.visible),"thermalState":ProcessInfo.processInfo.thermalState.rawValue,"apiEpoch":invocation.apiEpoch ?? sdkRuntime.manifest.apiEpoch,"runtimeFingerprint":invocation.runtimeFingerprint ?? sdkRuntime.manifest.fingerprint,"checkedWith":definition?.checkedWith ?? "host build"])
        let generation=invocation.id,token=invocation.transitionToken,noticeID=trace.id,mnemonic=invocation.mnemonic
        trace.onStraggler={ [weak self] in
            guard let self=self,self.active?.id==generation,self.active?.transitionToken==token else{return}
            self.showTransientNotice("Straggler detected · \(mnemonic)",id:noticeID,seconds:3)
        }
        invocation.measurement=trace
        #endif
    }
    func showTransientNotice(_ message:String,id:String=UUID().uuidString,seconds:Double) {
        transientNotice.stringValue=message
        transientNotice.identifier=NSUserInterfaceItemIdentifier(id)
        DispatchQueue.main.asyncAfter(deadline:.now()+seconds){[weak self] in
            guard let self=self,self.transientNotice.identifier?.rawValue==id else{return};self.transientNotice.stringValue=""
        }
    }
    func refreshPackBadge(){
        let directory=backend.directory
        DispatchQueue.global(qos:.utility).async{[weak self] in
            guard let data=try? Data(contentsOf:directory.appendingPathComponent("packs/registry.json")),let packs=try? JSONSerialization.jsonObject(with:data) as? [[String:Any]] else{return}
            let visible=packs.filter{($0["removed"] as? Bool) != true}
            let ready=visible.filter{$0["status"] as? String=="ready"}.count,failed=visible.filter{$0["status"] as? String=="failed"}.count,building=visible.contains{$0["status"] as? String=="building"}
            DispatchQueue.main.async{[weak self] in
                guard let self=self else{return}
                self.reloadCatalog()
                self.packsButton.title=failed>0 ? "Pack update failed" : ready>0 ? "Updates ready (\(ready))" : building ? "Building pack…" : "Manage Packs…"
                self.functionToolbar.needsLayout=true
                self.packsButton.contentTintColor=failed>0 ? self.commandErrorColor : ready>0 ? self.commandOrange : nil
                self.management?.render(packs)
            }
        }
    }
    func managePack(_ action:String,id:String?=nil,source:String?=nil,revision:String?=nil,completion:@escaping([String:Any])->Void){
        var payload:[String:Any]=["action":action];if let id=id{payload["id"]=id};if let source=source{payload["source"]=source};if let revision=revision{payload["revision"]=revision}
        backend.endpoint("/management/packs",payload:payload,mutation:true){[weak self] body in
            guard let self=self else{return};self.reloadCatalog();self.refreshPackBadge()
            completion(body)
        }
    }
}
