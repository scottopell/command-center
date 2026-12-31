#if RETAINED_NAVIGATION_PROBE
import Foundation
import Darwin

// The hostless runner and its windowless preflight both enter through this throwing initializer.
struct RetainedNavigationProbeSetup {
    let resources:NativeResources
    let data:URL

    init(environment:[String:String]=ProcessInfo.processInfo.environment) throws {
        let resourcePath=try Self.temporaryComponents(environment["CC_RETAINED_NAVIGATION_RESOURCES"],name:"CC_RETAINED_NAVIGATION_RESOURCES")
        guard resourcePath.count==3,resourcePath[0].hasPrefix("cc-retained-navigation-"),
              resourcePath[0] != "cc-retained-navigation-",resourcePath[1...].elementsEqual(["scratch","Resources"]) else {
            throw Self.invalid("Resources must be under the probe's temporary scratch root")
        }
        let dataPath=try Self.temporaryComponents(environment["COMMAND_CENTER_DATA_DIR"],name:"COMMAND_CENTER_DATA_DIR")
        guard dataPath.count==4,dataPath.prefix(2).elementsEqual(resourcePath.prefix(2)),
              dataPath[2] != "Resources",dataPath[3]=="data" else {
            throw Self.invalid("Data must be a separate case directory in the same scratch root")
        }
        let root=try Self.checked(resourcePath,leaf:mode_t(S_IFDIR),name:"resources")
        data=try Self.checked(dataPath,leaf:mode_t(S_IFDIR),name:"data")
        var resourceStat=stat(),caseStat=stat()
        guard lstat(root.path,&resourceStat)==0,lstat(data.deletingLastPathComponent().path,&caseStat)==0,
              resourceStat.st_dev != caseStat.st_dev || resourceStat.st_ino != caseStat.st_ino else {
            throw Self.invalid("Data case must not be the Resources directory")
        }
        let catalogFile=try Self.checked(resourcePath+["catalog.json"],leaf:mode_t(S_IFREG),name:"catalog.json")
        let runtimePath=resourcePath+["toolchain","runtime"]
        let runtimeDirectory=try Self.checked(runtimePath,leaf:mode_t(S_IFDIR),name:"SDK runtime")
        _=try Self.checked(runtimePath+["runtime.json"],leaf:mode_t(S_IFREG),name:"runtime.json")
        let catalog=try FunctionCatalog.read(catalogFile)
        let runtime=try SDKRuntime(directory:runtimeDirectory)
        guard catalog.commands.isEmpty,catalog.localSourceOrigins.isEmpty,catalog.runtime==nil,
              catalog.apiEpoch==1,runtime.manifest.apiEpoch==1,runtime.manifest.supportsRetainedNavigation else {
            throw Self.invalid("Expected an empty epoch-1 scratch catalog and a retained-navigation runtime")
        }
        let inventoryFile=try Self.checked(resourcePath+["runtime-files.json"],leaf:mode_t(S_IFREG),name:"SDK inventory")
        let files=Set(try JSONDecoder().decode([String].self,from:Data(contentsOf:inventoryFile)))
        guard files.contains("runtime.json"),files.contains("browser/style.css"),
              !runtime.manifest.imports.isEmpty,runtime.manifest.imports.values.allSatisfy({files.contains($0)}) else {
            throw Self.invalid("Incomplete SDK inventory or import map")
        }
        for entry in ["sdk","react","zod"] {
            guard runtime.manifest.imports["@command-center/runtime/"+entry]=="browser/\(entry).js" else {
                throw Self.invalid("Missing fixture SDK import: \(entry)")
            }
        }
        for asset in files.sorted() {
            _=try Self.checked(runtimePath+Self.components(asset),leaf:mode_t(S_IFREG),name:"SDK asset")
        }
        // SDKRuntime copies the entire directory, so reject unexpected files or links too.
        let actual=try Self.files(in:runtimeDirectory)
        guard actual==files else {throw Self.invalid("Unexpected files in scratch SDK runtime")}

        resources=NativeResources(directory:root,catalog:catalog,runtime:runtime)
    }

    func makeFixtureDirectory() throws -> URL {
        let directory=data.appendingPathComponent("cc-navigation-"+UUID().uuidString,isDirectory:true)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        return directory
    }

    private static func temporaryComponents(_ raw:String?,name:String) throws -> [String] {
        guard let raw=raw else{throw invalid("Missing \(name)")}
        // Darwin's /tmp is the system alias for /private/tmp. Accept only those two spellings,
        // then use one root for lstat and containment; Foundation can shorten either to /tmp.
        guard let root=["/private/tmp/","/tmp/"].first(where:{raw.utf8.starts(with:$0.utf8)}) else {
            throw invalid("\(name) must be an absolute path in /private/tmp")
        }
        var parts=Self.components(String(decoding:raw.utf8.dropFirst(root.utf8.count),as:UTF8.self))
        if parts.last==""{parts.removeLast()}
        guard !parts.isEmpty,parts.allSatisfy(safeComponent) else {throw invalid("Invalid components in \(name)")}
        return parts
    }

    private static func components(_ path:String)->[String] {
        path.utf8.split(separator:47,omittingEmptySubsequences:false).map{String(decoding:$0,as:UTF8.self)}
    }

    private static func safeComponent(_ name:String)->Bool {
        !name.isEmpty && name != "." && name != ".." && !name.utf8.contains(0) && !name.utf8.contains(47)
    }

    private static func files(in directory:URL,prefix:String="") throws -> Set<String> {
        var result=Set<String>()
        for name in try FileManager.default.contentsOfDirectory(atPath:directory.path) {
            let child=directory.appendingPathComponent(name),relative=prefix+name
            var status=stat()
            guard safeComponent(name),lstat(child.path,&status)==0 else {throw invalid("Invalid entry in SDK runtime")}
            switch status.st_mode & mode_t(S_IFMT) {
            case mode_t(S_IFDIR):result.formUnion(try files(in:child,prefix:relative+"/"))
            case mode_t(S_IFREG):result.insert(relative)
            default:throw invalid("Unsupported entry in SDK runtime: \(relative)")
            }
        }
        return result
    }

    private static func checked(_ parts:[String],leaf:mode_t,name:String) throws -> URL {
        var path="/private/tmp"
        for (index,part) in parts.enumerated() {
            guard safeComponent(part) else{throw invalid("Invalid \(name) component")}
            path += "/"+part
            var status=stat()
            let expected=index==parts.count-1 ? leaf : mode_t(S_IFDIR)
            // Never follow a link, even one to another directory inside the same run.
            guard lstat(path,&status)==0,status.st_mode & mode_t(S_IFMT)==expected else {
                throw invalid("Invalid \(name): missing entry, symbolic link, or wrong type at \(part)")
            }
        }
        return URL(fileURLWithPath:path,isDirectory:leaf==mode_t(S_IFDIR))
    }

    private static func invalid(_ message:String)->NSError {
        NSError(domain:"RetainedNavigationProbe",code:2,userInfo:[NSLocalizedDescriptionKey:message])
    }
}
#endif
