// Standalone CLI linked to the same CommandCenter dylib as the attended XCTest bundle.
import Foundation
@testable import CommandCenter

@main struct RetainedNavigationNativePreflight {
    static func main() {
        do {
            let setup=try RetainedNavigationProbeSetup()
            let fixture=try setup.makeFixtureDirectory()
            defer {try? SDKRuntimeCache.queue.sync{try FileManager.default.removeItem(at:fixture)}}
            let web=fixture.appendingPathComponent("packs/builds/preflight/web",isDirectory:true)
            try FileManager.default.createDirectory(at:web,withIntermediateDirectories:true)
            let entry:[String:Any]=["mnemonic":"CHECK","title":"Scratch preflight","packId":"probe.preflight",
                                    "apiEpoch":1,"webDirectory":web.path]
            try JSONSerialization.data(withJSONObject:["commands":[entry],"localSourceOrigins":[],"apiEpoch":1])
                .write(to:fixture.appendingPathComponent("packs/catalog.json"))
            let catalog=FunctionCatalog.installed(in:fixture,resources:setup.resources)
            let runtime=try SDKRuntime.selected(in:fixture,descriptor:catalog.runtime,bundled:setup.resources.runtime)
            let expected=fixture.appendingPathComponent("runtimes/\(setup.resources.runtime.manifest.fingerprint)")
            guard catalog.commands.map(\.mnemonic)==["CHECK"],
                  runtime.directory.resolvingSymlinksInPath().path==expected.resolvingSymlinksInPath().path,
                  runtime.manifest.imports==setup.resources.runtime.manifest.imports else {
                throw NSError(domain:"RetainedNavigationProbe",code:2,userInfo:[NSLocalizedDescriptionKey:"Scratch catalog or pinned runtime did not load as expected"])
            }
            print("PASS scratch setup and SDK pin (epoch \(runtime.manifest.apiEpoch)): \(setup.resources.directory.path); \(setup.data.path)")
        } catch {
            FileHandle.standardError.write(Data("REFUSED scratch setup: \(error.localizedDescription)\n".utf8))
            exit(2)
        }
    }
}
