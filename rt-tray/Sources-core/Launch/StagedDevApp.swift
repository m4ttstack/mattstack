import Foundation

/// The dev build `scripts/build-dev-app.ts --local` stages, under either
/// name the horsey rename allows, new first.
public enum StagedDevApp {
    public static let names = ["horsey-dev.app", "mattstack-dev.app"]

    public static func path(root: String, exists: (String) -> Bool) -> String? {
        names.map { "\(root)/staged/\($0)" }.first(where: exists)
    }
}
