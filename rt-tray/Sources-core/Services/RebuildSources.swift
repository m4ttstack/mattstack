import Foundation

/// The repo-tools trees the dev app can rebuild from, as the daemon's
/// `worktree:list` reports them (the daemon, not the tray, reads the git
/// checkouts, so listing them never asks for Documents access).
public struct RebuildSource: Equatable, Sendable {
    public let name: String
    public let path: String
    public let branch: String?
    public let kind: String
    public let lastActiveAt: String?
    /// The daemon's last reconciled HEAD; nil until it has seen the tree.
    public let headSha: String?
}

/// The daemon's `worktree:list` reply, as far as the rebuild menu needs it.
public struct WorktreeListPayload: Decodable, Sendable {
    public struct Row: Decodable, Sendable {
        struct MR: Decodable, Sendable { let state: String? }
        let name: String
        let path: String
        let branch: String?
        let kind: String?
        let repoName: String?
        let lastActiveAt: String?
        let lastSeenHeadSha: String?
        let state: String?
        let mr: MR?
    }
    public struct Inner: Decodable, Sendable { let trees: [Row] }
    public let ok: Bool
    public let data: Inner?
}

public enum RebuildSources {
    public struct Groups: Equatable, Sendable {
        public let main: [RebuildSource]
        public let recent: [RebuildSource]
        public let moreRt: [RebuildSource]
        public let moreOther: [RebuildSource]
    }

    /// The daemon's identity for the rt repo under each of its names: a clone
    /// made before a repo rename keeps the old origin.
    public static func repoIdentities(owner: String, names: [String]) -> [String] {
        names.map { "remote:github.com%2F\(owner)%2F\($0)" }
    }

    public static let rtRepoNames = repoIdentities(owner: Brand.repoOwner, names: Brand.allRepoNames)

    public static func parse(_ data: Data, repoNames: [String]) -> [RebuildSource] {
        guard let payload = try? JSONDecoder().decode(WorktreeListPayload.self, from: data) else { return [] }
        return sources(from: payload, repoNames: repoNames)
    }

    public static func sources(from payload: WorktreeListPayload, repoNames: [String]) -> [RebuildSource] {
        guard payload.ok, let trees = payload.data?.trees else { return [] }
        // A tree whose MR is done, or that rt has queued for disposal, is on
        // its way out and not worth building from.
        let finished: Set<String> = ["merged", "closed"]
        return trees.filter {
            ($0.repoName.map(repoNames.contains) ?? false) && $0.state != "disposable" && !finished.contains($0.mr?.state ?? "")
        }.map {
            RebuildSource(name: $0.name, path: $0.path, branch: $0.branch, kind: $0.kind ?? "", lastActiveAt: $0.lastActiveAt,
                          headSha: $0.lastSeenHeadSha)
        }
    }

    /// ISO-8601 timestamps sort lexically; a tree never active sorts last.
    public static func group(_ sources: [RebuildSource], recentLimit: Int) -> Groups {
        let main = sources.filter { $0.kind == "main" }
        let rest = sources.filter { $0.kind != "main" }.sorted { ($0.lastActiveAt ?? "") > ($1.lastActiveAt ?? "") }
        let recent = Array(rest.prefix(recentLimit))
        let older = rest.dropFirst(recentLimit)
        return Groups(main: main, recent: recent,
                      moreRt: older.filter { $0.kind == "ephemeral" },
                      moreOther: older.filter { $0.kind != "ephemeral" })
    }

    /// Only a label hint: the stage step still compares the uncommitted
    /// state before reusing the build.
    public static func isCached(_ source: RebuildSource, in cached: [DevBuild.BuildIdentity]) -> Bool {
        guard let sha = source.headSha, !sha.isEmpty else { return false }
        return cached.contains { $0.sha == sha && trimmed($0.tree) == trimmed(source.path) }
    }

    private static func trimmed(_ path: String) -> String {
        path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
    }
}
