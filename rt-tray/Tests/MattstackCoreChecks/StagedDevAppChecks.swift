import Foundation
import MattstackCore

let stagedDevAppChecks: [Check] = [
    Check("the staged dev app is found under the new name first") { c in
        let both: Set<String> = ["/r/staged/horsey-dev.app", "/r/staged/mattstack-dev.app"]
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { both.contains($0) }), "/r/staged/horsey-dev.app")
    },
    Check("the staged dev app is found under the old name") { c in
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { $0 == "/r/staged/mattstack-dev.app" }), "/r/staged/mattstack-dev.app")
    },
    Check("no staged dev app under either name is nil") { c in
        c.expectEqual(StagedDevApp.path(root: "/r", exists: { _ in false }), nil)
    },
    Check("the staged dev app's names, next name first") { c in
        c.expectEqual(StagedDevApp.names, ["horsey-dev.app", "mattstack-dev.app"])
    },
    Check("the staged dev app is written under the old name") { c in
        c.expectEqual(StagedDevApp.writtenPath(root: "/r"), "/r/staged/mattstack-dev.app")
    },
]
