import MattstackCore
import SwiftUI

enum SplashTuning {
    static let horseWidth: CGFloat = 240
    static let dismissFadeDuration: Double = 0.25
    static let animationSettleDuration = SplashTiming.settle(lastRevealDelay: SplashHorse.layers.compactMap(\.reveal).max() ?? 0)
    // Long enough that the finished horse registers before the window takes over.
    static let postSettleHold: Double = 0.3
    static var minimumVisibleDuration: Double { animationSettleDuration + postSettleHold }
}

private func hex(_ v: UInt32) -> Color {
    Color(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
}

/// brand/horsey/tokens.json: the logo group, the beige page and brand-ink.
private enum SplashColors {
    static let lightGround = hex(0xf4f2ee)
    static let darkGround = hex(0x0e1116)
    static let lightInk = hex(0x3a424c)
    static let signal = hex(0x46d2e4)
    static let devAmber = hex(0xffb347)

    static func fill(_ role: SplashHorse.Role, dev: Bool) -> Color {
        switch role {
        case .mane: return hex(0x4a5460)
        case .visor: return hex(0x3a424c)
        case .eye: return hex(0xf4f1eb)
        case .body: return hex(dev ? 0xffb347 : 0x20c3d8)
        case .bodyShade: return hex(dev ? 0xc7802a : 0x148da0)
        case .streak: return hex(dev ? 0xff9f43 : 0x21cabc)
        case .sparkle: return hex(dev ? 0xf2b632 : 0x38d394)
        }
    }
}

private let dotSide: CGFloat = 9
private let dotSpacing: CGFloat = 8
private let dotsGap: CGFloat = 22
private let unreachableGap: CGFloat = 28
private let unreachableWidth: CGFloat = 420

/// The mark's own center, so the splash can hold the mark at the window's
/// center while the Can't-reach panel stacks below it.
private extension VerticalAlignment {
    enum MarkCenter: AlignmentID {
        static func defaultValue(in dimensions: ViewDimensions) -> CGFloat { dimensions[VerticalAlignment.center] }
    }
    static let markCenter = VerticalAlignment(MarkCenter.self)
}

struct SplashView: View {
    let content: SplashContent
    let retry: () -> Void
    let restartDeck: (() -> Void)?
    @Environment(\.colorScheme) private var scheme

    private var dev: Bool { BundleFlavor.isDevBuild }

    var body: some View {
        ZStack(alignment: Alignment(horizontal: .center, vertical: .markCenter)) {
            (scheme == .dark ? SplashColors.darkGround : SplashColors.lightGround).ignoresSafeArea()
            VStack(spacing: unreachableGap) {
                mark
                    .alignmentGuide(.markCenter) { $0[VerticalAlignment.center] }
                if case .unreachable(let reason) = content {
                    UnreachablePanel(reason: reason, retry: retry, restartDeck: restartDeck,
                                     ink: scheme == .dark ? .white : SplashColors.lightInk)
                        .frame(width: unreachableWidth)
                        .transition(.opacity)
                }
            }
            .animation(.easeOut(duration: 0.2), value: content)
        }
        .overlay(alignment: .topTrailing) {
            if dev { DevBadge().padding(.top, 14).padding(.trailing, 16) }
        }
    }

    /// The waiting pixels ride in an overlay so their arrival never moves the horse.
    private var mark: some View {
        SplashHorseView(dev: dev)
            .frame(width: SplashTuning.horseWidth,
                   height: SplashTuning.horseWidth * SplashHorse.canvas.height / SplashHorse.canvas.width)
            .overlay(alignment: .bottom) {
                if content == .markWithSpinner {
                    WaitingPixels(dev: dev)
                        .offset(y: dotsGap + dotSide)
                        .transition(.opacity)
                }
            }
    }
}

/// Redraws only when a frame changes, so a splash left up (the Can't reach panel)
/// costs a few redraws a second at most, never one per display frame.
private struct StepSchedule: TimelineSchedule {
    let start: Date
    let next: (Double) -> Double

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> AnyIterator<Date> {
        var t = max(0, startDate.timeIntervalSince(start))
        var first = true
        return AnyIterator {
            if first { first = false; return start.addingTimeInterval(t) }
            let edge = next(t)
            guard edge.isFinite else { return nil }
            t = edge + SplashTiming.frameNudge
            return start.addingTimeInterval(t)
        }
    }
}

private let revealDelays = SplashHorse.layers.compactMap(\.reveal)

private struct SplashHorseView: View {
    let dev: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    var body: some View {
        TimelineView(StepSchedule(start: start, next: reduceMotion
            ? { _ in .infinity }
            : { SplashTiming.nextHorseChange(after: $0, revealDelays: revealDelays) })) { timeline in
            let elapsed = reduceMotion ? .infinity : timeline.date.timeIntervalSince(start)
            Canvas { context, size in
                let scale = size.width / SplashHorse.canvas.width
                context.scaleBy(x: scale, y: scale)
                for layer in SplashHorse.layers {
                    let opacity = layer.reveal.map { SplashTiming.revealOpacity(elapsed: elapsed, delay: $0) } ?? 1
                    guard opacity > 0 else { continue }
                    var path = Path()
                    for polygon in layer.polygons { path.addLines(polygon); path.closeSubpath() }
                    var ctx = context
                    ctx.opacity = opacity
                    ctx.fill(path, with: .color(SplashColors.fill(layer.role, dev: dev)), style: FillStyle(eoFill: true))
                }
                let openness = reduceMotion ? 1 : SplashTiming.eyeOpenness(elapsed: elapsed)
                for eye in SplashHorse.eyes {
                    context.fill(Path(eye), with: .color(SplashColors.fill(.visor, dev: dev)))
                    let h = max(1, eye.height * openness)
                    context.fill(Path(CGRect(x: eye.minX, y: eye.midY - h / 2, width: eye.width, height: h)),
                                 with: .color(SplashColors.fill(.eye, dev: dev)))
                }
            }
        }
        .onAppear { start = Date() }
        .accessibilityHidden(true)
    }
}

private struct WaitingPixels: View {
    let dev: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    var body: some View {
        TimelineView(StepSchedule(start: start, next: reduceMotion
            ? { _ in .infinity }
            : SplashTiming.nextDotsChange(after:))) { timeline in
            let elapsed = timeline.date.timeIntervalSince(start)
            HStack(spacing: dotSpacing) {
                ForEach(Array([SplashHorse.Role.body, .streak, .sparkle].enumerated()), id: \.offset) { index, role in
                    Rectangle()
                        .fill(SplashColors.fill(role, dev: dev))
                        .frame(width: dotSide, height: dotSide)
                        .opacity(reduceMotion ? 1 : SplashTiming.dotOpacity(elapsed: elapsed, index: index))
                }
            }
        }
        .onAppear { start = Date() }
        .accessibilityElement()
        .accessibilityLabel("Starting deck")
    }
}

private struct DevBadge: View {
    var body: some View {
        Text("dev")
            .font(.system(size: 12, weight: .semibold))
            .foregroundColor(SplashColors.darkGround)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(SplashColors.devAmber))
    }
}

private struct UnreachablePanel: View {
    let reason: String
    let retry: () -> Void
    let restartDeck: (() -> Void)?
    let ink: Color

    var body: some View {
        VStack(spacing: 10) {
            Text("Can't reach deck")
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(ink)
            Text(reason)
                .font(.system(size: 12))
                .foregroundColor(ink.opacity(0.7))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            HStack(spacing: 8) {
                Button(action: retry) { Text("Retry").foregroundColor(SplashColors.darkGround) }
                    .keyboardShortcut(.defaultAction)
                    .buttonStyle(.borderedProminent)
                    .tint(SplashColors.signal)
                if let restartDeck {
                    Button("Restart Deck", action: restartDeck)
                }
            }
            .padding(.top, 4)
        }
    }
}
