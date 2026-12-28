#!/usr/bin/env swift
// Рисует иконку BYOK Dock (1024×1024 PNG) в стиле логотипа сайта:
// тёмный скруглённый квадрат, лаймовый скруглённый квадрат,
// три вертикальные полосы и точка. Без янтарного ключа.
// Запуск: swift scripts/make-macos-icon.swift <output-1024.png>
// Затем: sips/iconutil → macos/Resources/AppIcon.icns (см. macos/README.md).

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

// Геометрия логотипа сайта (favicon.svg, viewBox 0 0 64 64),
// перенесённая в иконку с прозрачным полем 100 px по краям.
let origin: CGFloat = 100
let scale: CGFloat = 824.0 / 64.0
func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    // В сайте ось Y направлена вниз, в AppKit — вверх.
    CGPoint(x: origin + x * scale, y: origin + (64.0 - y) * scale)
}
let dark = NSColor(calibratedRed: 7.0 / 255.0, green: 9.0 / 255.0, blue: 10.0 / 255.0, alpha: 1.0)
let lime = NSColor(calibratedRed: 215.0 / 255.0, green: 255.0 / 255.0, blue: 115.0 / 255.0, alpha: 1.0)
let ink = NSColor(calibratedRed: 11.0 / 255.0, green: 14.0 / 255.0, blue: 8.0 / 255.0, alpha: 1.0)

// Внешний тёмный скруглённый квадрат.
let outer = CGRect(x: origin, y: origin, width: 64.0 * scale, height: 64.0 * scale)
let outerPath = NSBezierPath(roundedRect: outer, xRadius: 16.0 * scale, yRadius: 16.0 * scale)
dark.setFill()
outerPath.fill()

// Внутренний лаймовый скруглённый квадрат.
let inner = CGRect(
    x: origin + 7.0 * scale,
    y: origin + 7.0 * scale,
    width: 50.0 * scale,
    height: 50.0 * scale
)
let innerPath = NSBezierPath(roundedRect: inner, xRadius: 14.0 * scale, yRadius: 14.0 * scale)
lime.setFill()
innerPath.fill()

// Три вертикальные полосы разной высоты.
let bars = NSBezierPath()
bars.lineCapStyle = .round
bars.lineWidth = 4.4 * scale
for (x, bottom, top) in [(CGFloat(19), CGFloat(39), CGFloat(28)),
                         (CGFloat(32), CGFloat(39), CGFloat(18)),
                         (CGFloat(45), CGFloat(39), CGFloat(30))] {
    bars.move(to: p(x, bottom))
    bars.line(to: p(x, top))
}
ink.setStroke()
bars.stroke()

// Точка под центральной полосой.
let dotCenter = p(32, 46)
let dotRadius = 3.6 * scale
let dot = NSBezierPath(ovalIn: CGRect(
    x: dotCenter.x - dotRadius,
    y: dotCenter.y - dotRadius,
    width: dotRadius * 2,
    height: dotRadius * 2
))
ink.setFill()
dot.fill()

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
