import Foundation

struct NativeResources {
    let directory:URL
    let catalog:FunctionCatalog
    let runtime:SDKRuntime

    // A matching service catalog can select the reader, but WebKit only loads
    // the app's own SLOW bytes with this grant.
    func readingControlsDirectory(for target:FunctionCatalog.Command,dataDirectory:URL) -> URL? {
        guard target.mnemonic=="SLOW",target.packId=="cc.system",target.id=="slow",
              let bundled=catalog.commands.first(where:{$0.mnemonic=="SLOW" && $0.packId=="cc.system" && $0.id=="slow"}),
              let revision=bundled.revision,target.revision==revision,target.apiEpoch==bundled.apiEpoch else{return nil}
        let root=directory.resolvingSymlinksInPath().path
        let trusted=bundled.directory(in:directory).resolvingSymlinksInPath()
        let requested=target.directory(in:directory).resolvingSymlinksInPath().path
        let serviceCopy=dataDirectory.appendingPathComponent("service/functions/slow/web").resolvingSymlinksInPath().path
        guard trusted.path.hasPrefix(root+"/"),requested==trusted.path || requested==serviceCopy else{return nil}
        return trusted
    }

    #if !RETAINED_NAVIGATION_PROBE
    static let application:NativeResources = {
        NativeResources(directory:Bundle.main.resourceURL!,catalog:.current,runtime:.bundled)
    }()
    #endif
}

// REQ-FF-011: the shell consumes the same build catalog as the function registries.
struct FunctionCatalog: Decodable {
    struct Command: Decodable {
        let mnemonic:String;let title:String
        let id:String?;let packId:String?;let revision:String?
        let apiEpoch:Int?;let checkedWith:String?;let unavailableReason:String?
        let uiDirectory:String?;let webDirectory:String?;let operations:[String:Bool]?
        func directory(in resources:URL)->URL {
            if let directory=webDirectory{return URL(fileURLWithPath:directory)}
            return resources.appendingPathComponent(uiDirectory ?? "functions/\(mnemonic.lowercased())/web")
        }
    }
    let commands:[Command]
    let localSourceOrigins:[String]
    let apiEpoch:Int?
    let runtime:SDKRuntime.Descriptor?
    init(commands:[Command],localSourceOrigins:[String],apiEpoch:Int?=nil,runtime:SDKRuntime.Descriptor?=nil){self.commands=commands;self.localSourceOrigins=localSourceOrigins;self.apiEpoch=apiEpoch;self.runtime=runtime}
    static func read(_ url:URL) throws -> FunctionCatalog {
        try JSONDecoder().decode(FunctionCatalog.self,from:Data(contentsOf:url))
    }
    #if !RETAINED_NAVIGATION_PROBE
    static let current:FunctionCatalog = {
        guard let url=Bundle.main.url(forResource:"catalog",withExtension:"json"),let catalog=try? read(url) else {
            fatalError("Missing or invalid build catalog. Rebuild CommandCenter.")
        }
        return catalog
    }()
    #endif
    // REQ-PK-001/007: external catalog entries only refer to host-owned builds.
    static func installed(in directory:URL,resources:NativeResources)->FunctionCatalog {
        let current=resources.catalog
        let file=directory.appendingPathComponent("packs/catalog.json")
        guard let data=try? Data(contentsOf:file),let installed=try? JSONDecoder().decode(FunctionCatalog.self,from:data) else{return current}
        let buildRoot=directory.appendingPathComponent("packs/builds").resolvingSymlinksInPath().path+"/"
        let serviceRoot=directory.appendingPathComponent("service").resolvingSymlinksInPath().path+"/",bundleRoot=resources.directory.resolvingSymlinksInPath().path+"/"
        let accepted=installed.commands.filter{command in
            guard let path=command.webDirectory else{return false}
            let resolved=URL(fileURLWithPath:path).resolvingSymlinksInPath().path
            return command.packId=="cc.system" ? (resolved.hasPrefix(serviceRoot)||resolved.hasPrefix(bundleRoot)) : resolved.hasPrefix(buildRoot)
        }
        let system=accepted.filter{$0.packId=="cc.system"}
        let commands=(system.isEmpty ? current.commands : system)+accepted.filter{$0.packId != "cc.system"}
        guard Set(commands.map{$0.mnemonic}).count==commands.count else{return current}
        return FunctionCatalog(commands:commands,localSourceOrigins:Array(Set(current.localSourceOrigins+installed.localSourceOrigins)),apiEpoch:installed.apiEpoch ?? current.apiEpoch,runtime:installed.runtime)
    }
}
