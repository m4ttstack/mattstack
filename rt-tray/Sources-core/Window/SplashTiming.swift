import Foundation

/// The horsey startup animation's clock, as `brand/horsey/animations/horsey-startup.svg`
/// plays it: each layer fades in over 400 ms in six steps (full at 65%), and the
/// eyes blink once every 3 s.
public enum SplashTiming {
    static let revealSteps = 6.0
    static let revealFull = 0.4 * 0.65
    static let blinkPeriod = 3.0

    public static func revealOpacity(elapsed: Double, delay: Double) -> Double {
        let progress = (elapsed - delay) / revealFull
        guard progress > 0 else { return 0 }
        guard progress < 1 else { return 1 }
        return (progress * revealSteps).rounded(.down) / revealSteps
    }

    /// 1 is open, 0 is shut to a line. The SVG's keyframes shut the eyes at 50.67%
    /// of the cycle, and steps(2, end) holds a half-shut frame either side.
    public static func eyeOpenness(elapsed: Double) -> Double {
        let t = elapsed.truncatingRemainder(dividingBy: blinkPeriod) / blinkPeriod
        switch t {
        case 0.491667 ..< 0.506667, 0.521667 ..< 0.536667: return 0.5
        case 0.506667 ..< 0.521667: return 0
        default: return 1
        }
    }

    /// The three waiting pixels under the horse: each dims once per 1.2 s cycle,
    /// 0.2 s after the one before it.
    public static func dotOpacity(elapsed: Double, index: Int) -> Double {
        let local = elapsed - Double(index) * 0.2
        guard local >= 0 else { return 1 }
        return local.truncatingRemainder(dividingBy: 1.2) < 0.24 ? 0.25 : 1
    }

    public static func settle(lastRevealDelay: Double) -> Double { lastRevealDelay + revealFull }
}
