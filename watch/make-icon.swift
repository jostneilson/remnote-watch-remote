// Regenerates the app icon: swift make-icon.swift
import AppKit
let size = 1024
let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
ctx.setFillColor(CGColor(red: 0.13, green: 0.10, blue: 0.28, alpha: 1))
ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
let colors: [(CGFloat, CGFloat, CGFloat)] = [(0.90, 0.27, 0.27), (0.96, 0.55, 0.13), (0.24, 0.72, 0.35), (0.20, 0.52, 0.95)]
let tile: CGFloat = 250, gap: CGFloat = 36, origin = (CGFloat(size) - 2 * tile - gap) / 2
for (i, c) in colors.enumerated() {
    let x = origin + CGFloat(i % 2) * (tile + gap)
    let y = origin + CGFloat(1 - i / 2) * (tile + gap)
    ctx.setFillColor(CGColor(red: c.0, green: c.1, blue: c.2, alpha: 1))
    ctx.addPath(CGPath(roundedRect: CGRect(x: x, y: y, width: tile, height: tile), cornerWidth: 64, cornerHeight: 64, transform: nil))
    ctx.fillPath()
}
let png = NSBitmapImageRep(cgImage: ctx.makeImage()!).representation(using: .png, properties: [:])!
try! png.write(to: URL(fileURLWithPath: "App/Assets.xcassets/AppIcon.appiconset/icon.png"))
