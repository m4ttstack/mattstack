import Foundation

/// The horsey startup animation's clock, as `brand/horsey/animations/horsey-startup.svg`
/// plays it: each layer fades in over 400 ms in six steps (full at 65%), and the
/// eyes blink once every 3 s.
public enum SplashTiming {
    static let revealSteps = 6.0
    static let revealFull = 0.4 * 0.65
    static let blinkPeriod = 3.0
    /// The SVG's keyframes shut the eyes at 50.67% of the cycle, and steps(2, end)
    /// holds a half-shut frame either side.
    static let blinkEdges = [0.491667, 0.506667, 0.521667, 0.536667]
    static let dotPeriod = 1.2
    static let dotStagger = 0.2
    static let dotDim = 0.24
    static let dotCount = 3
    /// A redraw scheduled exactly on a step edge can round back to the old frame.
    public static let frameNudge = 0.001
    private static let past = 1e-9

    public static func revealOpacity(elapsed: Double, delay: Double) -> Double {
        let progress = (elapsed - delay) / revealFull
        guard progress > 0 else { return 0 }
        guard progress < 1 else { return 1 }
        return (progress * revealSteps).rounded(.down) / revealSteps
    }

    /// 1 is open, 0 is shut to a line.
    public static func eyeOpenness(elapsed: Double) -> Double {
        let t = elapsed.truncatingRemainder(dividingBy: blinkPeriod) / blinkPeriod
        switch t {
        case blinkEdges[0] ..< blinkEdges[1], blinkEdges[2] ..< blinkEdges[3]: return 0.5
        case blinkEdges[1] ..< blinkEdges[2]: return 0
        default: return 1
        }
    }

    public static func dotOpacity(elapsed: Double, index: Int) -> Double {
        let local = elapsed - Double(index) * dotStagger
        guard local >= 0 else { return 1 }
        return local.truncatingRemainder(dividingBy: dotPeriod) < dotDim ? 0.25 : 1
    }

    public static func nextHorseChange(after t: Double, revealDelays: [Double]) -> Double {
        let step = revealFull / revealSteps
        let reveals = revealDelays.flatMap { d in (1 ... Int(revealSteps)).map { d + Double($0) * step } }
        let cycle = (t / blinkPeriod).rounded(.down)
        let blinks = [cycle, cycle + 1].flatMap { c in blinkEdges.map { c * blinkPeriod + $0 * blinkPeriod } }
        return (reveals + blinks).filter { $0 > t + past }.min() ?? .infinity
    }

    public static func nextDotsChange(after t: Double) -> Double {
        (0 ..< dotCount).flatMap { i -> [Double] in
            let offset = Double(i) * dotStagger
            let cycle = max(0, ((t - offset) / dotPeriod).rounded(.down))
            return [cycle, cycle + 1].flatMap { c in [offset + c * dotPeriod, offset + dotDim + c * dotPeriod] }
        }
        .filter { $0 > t + past }.min() ?? .infinity
    }

    public static func settle(lastRevealDelay: Double) -> Double { lastRevealDelay + revealFull }
}
