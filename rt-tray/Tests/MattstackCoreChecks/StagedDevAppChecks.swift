import Foundation
import MattstackCore

let stagedDevAppChecks: [Check] = [
    Check("the staged dev app is found under the brand's name") { c in
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { $0 == "/r/staged/mattstack-dev.app" }), "/r/staged/mattstack-dev.app")
    },
    Check("no staged dev app is nil") { c in
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { _ in false }), nil)
    },
    Check("the staged dev app's names are the brand's") { c in
        c.expectEqual(StagedDevApp.names, ["mattstack-dev.app"])
    },
    Check("the staged dev app is written under the brand's name") { c in
        c.expectEqual(StagedDevApp.writtenPath(root: "/r"), "/r/staged/mattstack-dev.app")
    },
]
