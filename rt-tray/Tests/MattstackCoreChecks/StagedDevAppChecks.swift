import Foundation
import MattstackCore

let stagedDevAppChecks: [Check] = [
    Check("under a brand with a next name, the staged dev app is found under the next name first") { c in
        let names = StagedDevApp.bundleNames(devNames: ["other-dev", Brand.devName])
        let both: Set<String> = ["/r/staged/other-dev.app", "/r/staged/\(Brand.devName).app"]
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { both.contains($0) }, names: names), "/r/staged/other-dev.app")
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { $0 == "/r/staged/\(Brand.devName).app" }, names: names),
                      "/r/staged/\(Brand.devName).app")
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { _ in false }, names: names), nil)
    },
    Check("the staged dev app's bundle names keep the dev names' order, each as name.app") { c in
        c.expectEqual(StagedDevApp.bundleNames(devNames: ["other-dev", Brand.devName]), ["other-dev.app", "\(Brand.devName).app"])
    },
    Check("the staged dev app is found under the brand's name") { c in
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { $0 == "/r/staged/\(Brand.devName).app" }), "/r/staged/\(Brand.devName).app")
    },
    Check("no staged dev app is nil") { c in
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { _ in false }), nil)
    },
    Check("the staged dev app's names are the brand's") { c in
        c.expectEqual(StagedDevApp.names, Brand.allDevNames.map { "\($0).app" })
    },
    Check("the staged dev app is written under the brand's name") { c in
        c.expectEqual(StagedDevApp.writtenPath(root: "/r"), "/r/staged/\(Brand.devName).app")
    },
]
