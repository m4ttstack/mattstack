import Foundation

/// The dev build `scripts/build-dev-app.ts --local` stages, under any of the
/// brand's dev names, next first.
public enum StagedDevApp {
    public static let names = bundleNames(devNames: Brand.allDevNames)

    public static func bundleNames(devNames: [String]) -> [String] {
        devNames.map { "\($0).app" }
    }

    public static func path(root: String, exists: (String) -> Bool, names: [String] = StagedDevApp.names) -> String? {
        names.map { "\(root)/staged/\($0)" }.first(where: exists)
    }

    /// Where `dev-app-stage.ts` stages a build: the current dev name.
    public static func writtenPath(root: String) -> String {
        "\(root)/staged/\(Brand.devName).app"
    }
}
