import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const resources = resolve(import.meta.dirname, '../resources')
const temp = mkdtempSync(join(tmpdir(), 'banjang-icon-'))
try {
  execFileSync('swift', ['-module-cache-path', join(temp, 'modules'), '-e', `
    import AppKit
    let root = URL(fileURLWithPath: CommandLine.arguments[1])
    let image = NSImage(contentsOf: root.appendingPathComponent("icon.svg"))!
    // ICNS 항목의 길이에는 8바이트 헤더도 포함합니다.
    func chunk(_ type: String, _ data: Data) -> Data {
      let length = withUnsafeBytes(of: UInt32(data.count + 8).bigEndian) { Data($0) }
      return Data(type.utf8) + length + data
    }
    var icons = Data()
    for (size, normal, retina) in [(16,"icp4","ic11"), (32,"icp5","ic12"),
        (128,"ic07","ic13"), (256,"ic08","ic14"), (512,"ic09","ic10")] {
      for (pixels, type) in [(size, normal), (size * 2, retina)] {
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
          bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
          colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)!
        let rect = NSRect(x: 0, y: 0, width: pixels, height: pixels)
        NSColor.clear.setFill()
        rect.fill(using: .copy)
        image.draw(in: rect)
        NSGraphicsContext.restoreGraphicsState()
        let png = bitmap.representation(using: .png, properties: [:])!
        icons.append(chunk(type, png))
        if pixels == 1024 { try png.write(to: root.appendingPathComponent("icon.png")) }
      }
    }
    try chunk("icns", icons).write(to: root.appendingPathComponent("icon.icns"))
  `, resources], { stdio: 'inherit' })
} finally {
  rmSync(temp, { recursive: true, force: true })
}
