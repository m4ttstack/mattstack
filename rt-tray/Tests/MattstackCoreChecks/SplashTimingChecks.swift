import Foundation
@testable import MattstackCore

let splashTimingChecks: [Check] = [
    Check("a layer is hidden until its reveal delay") { c in
        try c.requireEqual(SplashTiming.revealOpacity(elapsed: 0.299, delay: 0.3), 0)
    },
    Check("a layer steps in six frames and is full at 65% of 400 ms") { c in
        let start = 0.5
        try c.requireEqual(SplashTiming.revealOpacity(elapsed: start, delay: start), 0)
        try c.requireEqual(SplashTiming.revealOpacity(elapsed: start + 0.26 * 0.5, delay: start), 3.0 / 6.0)
        try c.requireEqual(SplashTiming.revealOpacity(elapsed: start + 0.26, delay: start), 1)
        try c.requireEqual(SplashTiming.revealOpacity(elapsed: start + 5, delay: start), 1)
    },
    Check("the eyes are open for most of each 3 s cycle") { c in
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 0), 1)
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 1.4), 1)
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 1.7), 1)
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 3 + 1.4), 1)
    },
    Check("a blink steps open, half, shut, half, open like the SVG") { c in
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 1.49), 0.5)
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 1.54), 0)
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 1.58), 0.5)
        try c.requireEqual(SplashTiming.eyeOpenness(elapsed: 6 + 1.54), 0)
    },
    Check("each waiting pixel dims for 0.24 s of a 1.2 s cycle, 0.2 s after the one before") { c in
        try c.requireEqual(SplashTiming.dotOpacity(elapsed: 0.1, index: 0), 0.25)
        try c.requireEqual(SplashTiming.dotOpacity(elapsed: 0.3, index: 0), 1)
        try c.requireEqual(SplashTiming.dotOpacity(elapsed: 0.1, index: 1), 1)
        try c.requireEqual(SplashTiming.dotOpacity(elapsed: 0.3, index: 1), 0.25)
        try c.requireEqual(SplashTiming.dotOpacity(elapsed: 0.5, index: 2), 0.25)
        try c.requireEqual(SplashTiming.dotOpacity(elapsed: 1.2 + 0.1, index: 0), 0.25)
    },
    Check("during the reveal the horse next changes at a layer's next step") { c in
        let step = 0.26 / 6
        try c.requireEqual(SplashTiming.nextHorseChange(after: 0, revealDelays: [0.3, 0.5]), 0.3 + step)
        try c.requireEqual(SplashTiming.nextHorseChange(after: 0.3 + step, revealDelays: [0.3, 0.5]), 0.3 + 2 * step)
    },
    Check("once settled the horse next changes at the blink") { c in
        try c.requireEqual(SplashTiming.nextHorseChange(after: 2, revealDelays: [0.3]), 3 + 3 * 0.491667)
        try c.requireEqual(SplashTiming.nextHorseChange(after: 3 + 3 * 0.491667, revealDelays: [0.3]), 3 + 3 * 0.506667)
    },
    Check("the waiting pixels next change where one dims or relights") { c in
        try c.requireEqual(SplashTiming.nextDotsChange(after: 0), 0.2)
        try c.requireEqual(SplashTiming.nextDotsChange(after: 0.2), 0.24)
        try c.requireEqual(SplashTiming.nextDotsChange(after: 0.64), 1.2)
    },
    Check("a change time lands on the new frame") { c in
        let t = SplashTiming.nextHorseChange(after: 0, revealDelays: [0.3])
        try c.requireEqual(SplashTiming.revealOpacity(elapsed: t + SplashTiming.frameNudge, delay: 0.3), 1.0 / 6.0)
    },
    Check("the animation settles when the last layer is full") { c in
        try c.requireEqual(SplashTiming.settle(lastRevealDelay: 0.845), 0.845 + 0.26)
    },
]
