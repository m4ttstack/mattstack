import Foundation
import MattstackCore

private let rtRepo = "remote:github.com%2Fm4ttstack%2Fmattstack"

private func tree(_ name: String, kind: String, active: String?, repo: String = rtRepo) -> [String: Any] {
    var t: [String: Any] = ["name": name, "path": "/trees/\(name)", "kind": kind, "branch": "b-\(name)", "repoName": repo]
    if let active { t["lastActiveAt"] = active }
    return t
}

private func payload(_ trees: [[String: Any]]) -> Data {
    try! JSONSerialization.data(withJSONObject: ["ok": true, "data": ["trees": trees]])
}

let rebuildSourcesChecks: [Check] = [
    Check("a clone whose origin still has a previous repo name is offered beside one with the current name") { c in
        let data = payload([
            tree("current", kind: "main", active: "2026-09-24T15:00:00Z", repo: "remote:github.com%2Fm4ttstack%2Fnewrepo"),
            tree("old-origin", kind: "ephemeral", active: "2026-09-24T14:00:00Z"),
            tree("other-app", kind: "ephemeral", active: "2026-09-24T16:00:00Z", repo: "remote:github.com%2Fm4ttstack%2Fapp-kit"),
        ])
        let repos = RebuildSources.repoIdentities(owner: "m4ttstack", names: ["newrepo", "mattstack"])
        c.expectEqual(RebuildSources.parse(data, repoNames: repos).map(\.name), ["current", "old-origin"])
        c.expectEqual(RebuildSources.rtRepoNames.first, "remote:github.com%2F\(Brand.repoOwner)%2F\(Brand.repoName)")
    },
    Check("trees whose MR merged or closed, or that rt marked disposable, are not offered") { c in
        var merged = tree("merged-one", kind: "ephemeral", active: "2026-09-24T10:00:00Z")
        merged["mr"] = ["iid": 1, "state": "merged"]
        var closed = tree("closed-one", kind: "ephemeral", active: "2026-09-24T10:00:00Z")
        closed["mr"] = ["iid": 2, "state": "closed"]
        var disposable = tree("dirty-one", kind: "ephemeral", active: "2026-09-24T10:00:00Z")
        disposable["state"] = "disposable"
        var open = tree("open-one", kind: "ephemeral", active: "2026-09-24T10:00:00Z")
        open["mr"] = ["iid": 3, "state": "opened"]
        let fresh = tree("fresh-one", kind: "ephemeral", active: "2026-09-24T10:00:00Z")
        let names = RebuildSources.parse(payload([merged, closed, disposable, open, fresh]), repoNames: [rtRepo]).map(\.name)
        c.expectEqual(names, ["open-one", "fresh-one"])
    },
    Check("rebuild sources are the rt repo's trees only, from the daemon's worktree:list payload") { c in
        let data = payload([
            tree("repo-tools", kind: "main", active: "2026-09-24T15:00:00Z"),
            tree("treebeard", kind: "ephemeral", active: "2026-09-24T14:00:00Z"),
            tree("other-app", kind: "ephemeral", active: "2026-09-24T16:00:00Z", repo: "remote:github.com%2Fm4ttstack%2Fapp-kit"),
        ])
        let sources = RebuildSources.parse(data, repoNames: [rtRepo])
        c.expectEqual(sources.map(\.name), ["repo-tools", "treebeard"])
        c.expectEqual(sources.first?.path, "/trees/repo-tools")
        c.expectEqual(sources.last?.branch, "b-treebeard")
        c.expectEqual(RebuildSources.parse(Data("nope".utf8), repoNames: [rtRepo]), [])
    },
    Check("the menu groups sources into main, a few recent, and the rest tucked away") { c in
        var trees = [tree("repo-tools", kind: "main", active: "2026-09-24T09:00:00Z")]
        for i in 1...9 { trees.append(tree("wt\(i)", kind: "ephemeral", active: "2026-09-24T1\(i % 10):00:00Z")) }
        trees.append(tree("scratchy", kind: "unmanaged", active: nil))
        let groups = RebuildSources.group(RebuildSources.parse(payload(trees), repoNames: [rtRepo]), recentLimit: 5)
        c.expectEqual(groups.main.map(\.name), ["repo-tools"])
        c.expectEqual(groups.recent.map(\.name), ["wt9", "wt8", "wt7", "wt6", "wt5"], "most recently active first")
        c.expectEqual(groups.moreRt.map(\.name), ["wt4", "wt3", "wt2", "wt1"])
        c.expectEqual(groups.moreOther.map(\.name), ["scratchy"])
    },
    Check("few worktrees means nothing is tucked away") { c in
        let trees = [tree("repo-tools", kind: "main", active: nil), tree("a", kind: "ephemeral", active: "2026-09-24T10:00:00Z")]
        let groups = RebuildSources.group(RebuildSources.parse(payload(trees), repoNames: [rtRepo]), recentLimit: 5)
        c.expectEqual(groups.recent.map(\.name), ["a"])
        c.expect(groups.moreRt.isEmpty && groups.moreOther.isEmpty)
    },
    Check("a tree is marked cached when a cached build is of its path at its current head sha") { c in
        var head = tree("smaug", kind: "ephemeral", active: nil)
        head["lastSeenHeadSha"] = String(repeating: "a", count: 40)
        let bare = tree("bare", kind: "ephemeral", active: nil)
        let sources = RebuildSources.parse(payload([head, bare]), repoNames: [rtRepo])
        c.expectEqual(sources.first?.headSha, String(repeating: "a", count: 40))
        let cached = [DevBuild.BuildIdentity(tree: "/trees/smaug", sha: String(repeating: "a", count: 40), diffHash: "0f0f", version: "v1"),
                      DevBuild.BuildIdentity(tree: "/trees/bare", sha: String(repeating: "a", count: 40), diffHash: "clean", version: "v1")]
        c.expect(RebuildSources.isCached(sources[0], in: cached), "sha match is enough for the label")
        c.expect(!RebuildSources.isCached(sources[1], in: cached), "a tree with no known head sha is never marked")
        let moved = [DevBuild.BuildIdentity(tree: "/trees/smaug", sha: String(repeating: "b", count: 40), diffHash: "clean", version: "v1")]
        c.expect(!RebuildSources.isCached(sources[0], in: moved), "a build of an older commit is not this tree's head")
    },
]
