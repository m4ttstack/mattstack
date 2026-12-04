import AppKit
import CoreGraphics
import Foundation

let ground = NSColor(srgbRed: 0.102, green: 0.106, blue: 0.149, alpha: 1).cgColor
let groundLow = NSColor(srgbRed: 0.055, green: 0.059, blue: 0.094, alpha: 1).cgColor
// The leader, then its echoes: one hue per step, the way a 70s motion trail
// separates into colour as it lags behind the subject.
let trail: [CGColor] = [
    NSColor(srgbRed: 0.416, green: 0.541, blue: 0.937, alpha: 1).cgColor,
    NSColor(srgbRed: 0.639, green: 0.478, blue: 0.937, alpha: 1).cgColor,
    NSColor(srgbRed: 0.878, green: 0.518, blue: 0.831, alpha: 1).cgColor,
]
let mark = NSColor(srgbRed: 0.847, green: 0.678, blue: 0.996, alpha: 1).cgColor


// The robo-pony from brand/horsey/explorations/robo-pony/horsey-mark-signal.svg, on its
// 100x100 y-down grid, so it drops into the ram's slot unchanged.
enum Pony {
    static let bodyPaths = [
        "M55.73 6.47C58.04 6.64 59.49 8.92 60.47 10.79C62.67 15.01 63.32 19.03 62.97 23.74C66.94 26.6 70.25 30.42 72.18 34.98C76.71 45.69 78.6 58.23 78.89 69.8C78.96 72.39 79.08 76.06 78.18 78.41C76.55 82.64 72.04 85.51 68.12 87.27C60.33 90.74 51.86 91.99 43.39 92C39.25 92 34.78 92.18 32.84 87.51C30.72 82.41 34.32 79.36 37.21 75.85C38.45 74.35 39.58 72.3 40.32 70.43C40.85 69.03 41.09 67.98 41.21 66.52C47.94 66.56 52.95 66.94 58.66 62.43C60.07 61.33 62.41 59.18 62.63 57.3C62.74 56.26 62.27 55.61 61.64 54.84C56 64.62 49.95 63.99 39.96 63.99C33.06 64.38 22.6 65.08 16.32 63.13C9.2 60.9 7.81 53.22 9.76 47.78C11.57 43.17 16.18 41.5 18.41 39.69C18.73 37.59 19.04 35.46 19.33 33.31C19.84 29.69 20.05 26.5 22.77 23.76C24.11 22.42 25.79 21.48 27.64 21.01C29.73 20.5 34.12 20.67 36.46 20.67L48.65 20.67C48.96 16.62 50.87 7.27 55.73 6.47Z",
        "M29.47 8.42C32.92 8.17 36.73 12.05 38.48 14.69C38.29 15.87 38.16 17.02 38.03 18.21L35.56 18.21C33.2 18.21 29.42 18.03 27.25 18.5C26.58 15.62 25.73 9.5 29.47 8.42Z",
        "M77.55 12.23C78.78 12.23 79.89 12.78 80.48 13.89C80.86 14.63 80.94 15.5 80.69 16.3C80.14 18.05 77.17 19.29 75.6 20.14C73.18 21.46 70.75 22.76 68.32 24.06C68.21 24.12 68 24.25 67.88 24.25C67.35 24.25 66.06 22.89 65.58 22.48C65.6 21.17 65.61 19.92 65.42 18.63C67.19 17.65 76.25 12.52 77.55 12.23Z",
        "M81.99 20.8C83.36 20.72 84.57 21.22 85.17 22.54C85.52 23.31 85.54 24.19 85.24 24.98C84.59 26.61 81.72 27.54 80.15 28.23L73.19 31.33C72.02 29.55 70.95 27.91 69.59 26.26C72.06 25.12 74.54 23.99 77.03 22.88C78.31 22.3 80.7 21.15 81.99 20.8Z",
        "M85.2 29.89C85.88 29.75 86.58 29.85 87.21 30.16C89.39 31.26 89.6 34.56 87.31 35.56C84.38 36.84 81.01 37.77 77.94 38.76L76.43 39.22C75.77 37.17 75.11 35.5 74.26 33.54C77.64 32.42 81.88 30.8 85.2 29.89Z",
        "M87.84 39.23C88.41 39.29 88.94 39.42 89.42 39.7C90.76 40.5 91.58 42.44 90.64 43.83C89.73 45.19 88.38 45.45 86.89 45.8C84.71 46.3 82.52 46.77 80.33 47.23L78.77 47.61C78.36 45.64 77.77 43.64 77.2 41.72C79.99 41 85.13 39.65 87.84 39.23Z"
    ]

    static func svgPath(_ d: String, into path: CGMutablePath) {
        let scanner = Scanner(string: d)
        scanner.charactersToBeSkipped = .whitespacesAndNewlines
        func num() -> CGFloat { CGFloat(scanner.scanDouble()!) }
        while !scanner.isAtEnd {
            guard let op = scanner.scanCharacter() else { break }
            switch op {
            case "M": path.move(to: CGPoint(x: num(), y: num()))
            case "L": path.addLine(to: CGPoint(x: num(), y: num()))
            case "C":
                let c1 = CGPoint(x: num(), y: num()), c2 = CGPoint(x: num(), y: num()), p = CGPoint(x: num(), y: num())
                path.addCurve(to: p, control1: c1, control2: c2)
            case "Z": path.closeSubpath()
            default: fatalError("unsupported path op \(op)")
            }
        }
    }

    static func body() -> CGPath {
        let path = CGMutablePath()
        for d in bodyPaths { svgPath(d, into: path) }
        path.addPath(CGPath(roundedRect: CGRect(x: 41.11, y: 7.51, width: 3.25, height: 11.54), cornerWidth: 1.625, cornerHeight: 1.625, transform: nil))
        path.addEllipse(in: CGRect(x: 42.9 - 3.57, y: 5.57 - 3.57, width: 7.14, height: 7.14))
        return path
    }

    static func eyes() -> CGPath {
        let path = CGMutablePath()
        path.addEllipse(in: CGRect(x: 14.37 - 1.96, y: 51.69 - 1.96, width: 3.92, height: 3.92))
        path.addPath(CGPath(roundedRect: CGRect(x: 32.23, y: 34.78, width: 17.54, height: 9.05), cornerWidth: 4.525, cornerHeight: 4.525, transform: nil))
        return path
    }

    static func glint() -> CGPath {
        CGPath(ellipseIn: CGRect(x: 36.76 - 1.56, y: 38.46 - 1.56, width: 3.12, height: 3.12), transform: nil)
    }
}

func squircle(in rect: CGRect) -> CGPath {
    CGPath(roundedRect: rect, cornerWidth: rect.width * 0.2237, cornerHeight: rect.width * 0.2237, transform: nil)
}

func render(size: CGFloat, to url: URL) {
    let ctx = CGContext(data: nil, width: Int(size), height: Int(size), bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let inset = size * 0.086
    let body = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
    ctx.saveGState()
    ctx.addPath(squircle(in: body))
    ctx.clip()
    let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                              colors: [ground, groundLow] as CFArray, locations: [0, 1])!
    ctx.drawLinearGradient(gradient, start: CGPoint(x: 0, y: body.maxY), end: CGPoint(x: 0, y: body.minY), options: [])

    // Fit the ram inside the squircle with its own margin, centred on its
    // real bounds rather than on the 512 canvas the asset was exported at.
    let ram = Pony.body()
    let bounds = ram.boundingBoxOfPath
    let margin = body.width * 0.19
    let target = body.insetBy(dx: margin, dy: margin)
    let scale = target.height / bounds.height * 0.87

    /// Places the ram at a scale and offset inside the tile, flipping y
    /// because the asset's own transform leaves it in SVG's y-down space.
    func placed(scale: CGFloat, dx: CGFloat, dy: CGFloat) -> CGPath {
        var fit = CGAffineTransform(translationX: target.midX - bounds.midX * scale + dx - target.width * 0.13,
                                    y: target.midY + bounds.midY * scale + dy - target.height * 0.05)
            .scaledBy(x: scale, y: -scale)
        return ram.copy(using: &fit)!
    }

    ctx.addPath(squircle(in: body))
    ctx.clip()

    func fill(_ path: CGPath, color: CGColor) {
        ctx.setFillColor(color)
        ctx.addPath(path)
        ctx.fillPath()
    }

    // Echoes at the SAME size as the leader, stepping back along one axis:
    // a motion trail reads as one animal moving, where scaling each copy down
    // would read as three animals standing at different distances.
    for (index, color) in trail.enumerated() {
        let back = CGFloat(trail.count - index)
        ctx.setAlpha(0.58 + 0.13 * CGFloat(index))
        fill(placed(scale: scale, dx: target.width * 0.105 * back, dy: target.height * 0.075 * back), color: color)
    }
    ctx.setAlpha(1)
    fill(placed(scale: scale, dx: 0, dy: 0), color: mark)
    // The face rides on the leader only, by the brand's size rules: visor and
    // nostril from 32 px, the glint from 64 px.
    func placedPart(_ part: CGPath) -> CGPath {
        var fit = CGAffineTransform(translationX: target.midX - bounds.midX * scale - target.width * 0.13,
                                    y: target.midY + bounds.midY * scale - target.height * 0.05)
            .scaledBy(x: scale, y: -scale)
        return part.copy(using: &fit)!
    }
    if size >= 32 { fill(placedPart(Pony.eyes()), color: groundLow) }
    if size >= 64 { fill(placedPart(Pony.glint()), color: NSColor.white.cgColor) }
    ctx.restoreGState()

    let image = ctx.makeImage()!
    try! NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])!.write(to: url)
}

// macOS wants both scales of each slot. The set is written whole, Contents
// included, so regenerating never leaves a half-updated catalog behind.
struct Slot {
    let size: Int
    let scale: Int
    var pixels: Int { size * scale }
    var file: String { "icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png" }
}

let slots = [16, 32, 128, 256, 512].flatMap { [Slot(size: $0, scale: 1), Slot(size: $0, scale: 2)] }

let out = URL(fileURLWithPath: CommandLine.arguments[1])
try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
for slot in slots {
    render(size: CGFloat(slot.pixels), to: out.appendingPathComponent(slot.file))
}

let images = slots.map { slot in
    """
        {
          "filename" : "\(slot.file)",
          "idiom" : "mac",
          "scale" : "\(slot.scale)x",
          "size" : "\(slot.size)x\(slot.size)"
        }
    """
}.joined(separator: ",\n")

let contents = """
{
  "images" : [
\(images)
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}

"""
try! contents.write(to: out.appendingPathComponent("Contents.json"), atomically: true, encoding: .utf8)
print("wrote \(slots.count) icons to \(out.path)")
