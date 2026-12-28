#!/usr/bin/env swift
// Рисует иконку BYOK Dock (1024×1024 PNG): тёмный скруглённый квадрат + янтарный ключ.
// Запуск: swift scripts/make-macos-icon.swift <output-1024.png>
// Затем: sips -z + iconutil -c icns (см. macos/README.md).

import AppKit
import Foundation

let outputPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon-1024.png"
let side = 1024

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: side,
    pixelsHigh: side,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    fputs("Не удалось создать bitmap\n", stderr)
    exit(1)
}

NSGraphicsContext.saveGraphicsState()
guard let graphicsContext = NSGraphicsContext(bitmapImageRep: rep) else {
    fputs("Не удалось создать контекст\n", stderr)
    exit(1)
}
NSGraphicsContext.current = graphicsContext
let ctx = graphicsContext.cgContext

let full = CGRect(x: 0, y: 0, width: side, height: side)
ctx.clear(full)

// Фон: скруглённый квадрат с прозрачными углами (macOS сам добавляет тень/маску).
let inset: CGFloat = 100
let backgroundRect = CGRect(x: inset, y: inset, width: 824, height: 824)
let radius: CGFloat = 185
let backgroundPath = NSBezierPath(roundedRect: backgroundRect, xRadius: radius, yRadius: radius)

NSGraphicsContext.saveGraphicsState()
backgroundPath.addClip()
let backgroundGradient = NSGradient(colors: [
    NSColor(calibratedRed: 0.17, green: 0.18, blue: 0.21, alpha: 1.0),
    NSColor(calibratedRed: 0.055, green: 0.06, blue: 0.075, alpha: 1.0),
])!
backgroundGradient.draw(in: backgroundPath, angle: -90)

// Мягкое янтарное свечение в верхней части.
let glow = NSGradient(colors: [
    NSColor(calibratedRed: 0.96, green: 0.62, blue: 0.07, alpha: 0.22),
    NSColor(calibratedRed: 0.96, green: 0.62, blue: 0.07, alpha: 0.0),
])!
glow.draw(
    in: NSBezierPath(ovalIn: CGRect(x: 170, y: 500, width: 720, height: 520)),
    relativeCenterPosition: NSPoint(x: -0.1, y: 0.1)
)
NSGraphicsContext.restoreGraphicsState()

// Тонкая светлая рамка.
NSGraphicsContext.saveGraphicsState()
backgroundPath.addClip()
NSColor(white: 1.0, alpha: 0.14).setStroke()
backgroundPath.lineWidth = 8
backgroundPath.stroke()
NSGraphicsContext.restoreGraphicsState()

// Янтарный ключ.
let amberGradient = NSGradient(colors: [
    NSColor(calibratedRed: 1.0, green: 0.82, blue: 0.38, alpha: 1.0),
    NSColor(calibratedRed: 0.96, green: 0.62, blue: 0.07, alpha: 1.0),
    NSColor(calibratedRed: 0.85, green: 0.45, blue: 0.02, alpha: 1.0),
])!

// Кольцо (bow) ключа слева: even-odd, чтобы внутренний овал стал отверстием.
let ringPath = NSBezierPath()
ringPath.windingRule = .evenOdd
let ringCenter = CGPoint(x: 395, y: 540)
let outerRadius: CGFloat = 148
let innerRadius: CGFloat = 64
ringPath.appendOval(in: CGRect(x: ringCenter.x - outerRadius, y: ringCenter.y - outerRadius, width: outerRadius * 2, height: outerRadius * 2))
ringPath.appendOval(in: CGRect(x: ringCenter.x - innerRadius, y: ringCenter.y - innerRadius, width: innerRadius * 2, height: innerRadius * 2))

// Стержень и зубцы — отдельные фигуры поверх кольца, чтобы перекрытия не давали дыр.
let shaftPath = NSBezierPath(roundedRect: CGRect(x: 470, y: 540 - 40, width: 330, height: 80), xRadius: 30, yRadius: 30)
let tooth1 = NSBezierPath(roundedRect: CGRect(x: 610, y: 405, width: 70, height: 150), xRadius: 18, yRadius: 18)
let tooth2 = NSBezierPath(roundedRect: CGRect(x: 710, y: 455, width: 70, height: 100), xRadius: 18, yRadius: 18)
let keyParts = [ringPath, shaftPath, tooth1, tooth2]

NSGraphicsContext.saveGraphicsState()
for part in keyParts {
    amberGradient.draw(in: part, angle: -90)
}
NSGraphicsContext.restoreGraphicsState()

// Блик по верхней кромке кольца.
NSGraphicsContext.saveGraphicsState()
let highlight = NSBezierPath()
highlight.appendArc(
    withCenter: ringCenter,
    radius: outerRadius - 22,
    startAngle: 70,
    endAngle: 125,
    clockwise: false
)
highlight.lineWidth = 12
highlight.lineCapStyle = .round
NSColor(white: 1.0, alpha: 0.35).setStroke()
highlight.stroke()
NSGraphicsContext.restoreGraphicsState()

NSGraphicsContext.restoreGraphicsState()

guard let png = rep.representation(using: .png, properties: [:]) else {
    fputs("Не удалось закодировать PNG\n", stderr)
    exit(1)
}
let url = URL(fileURLWithPath: outputPath)
do {
    try png.write(to: url)
    print("Иконка записана: \(url.path) (\(side)×\(side))")
} catch {
    fputs("Ошибка записи: \(error.localizedDescription)\n", stderr)
    exit(1)
}
