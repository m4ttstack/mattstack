import Foundation

/// The app's own URL schemes. `horsey://` is registered beside `mattstack://`
/// so links minted under either name open the app.
public enum AppURLScheme {
    public static let all: Set<String> = ["mattstack", "horsey"]

    public static func isApp(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return all.contains(scheme)
    }
}
