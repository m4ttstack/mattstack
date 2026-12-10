import Foundation

/// The app's own URL schemes: every brand name is registered, so links minted
/// under any of them open the app.
public enum AppURLScheme {
    public static let all = Set(Brand.allNames)

    public static func isApp(_ url: URL, names: [String] = Brand.allNames) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return names.contains(scheme)
    }
}
