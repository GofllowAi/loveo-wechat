// 把设计好的图标原图（desktop/assets/icon-source.png）做成 macOS / Windows 能用的应用图标。
//
// 原图是一张 1254×1254 的方图：浅灰背景上放着一块圆角方块（带自己的阴影）。直接用的话，
// Dock 里四个角会露出灰色背景，所以这里：
//   1. 沿着圆角方块的边把它抠出来（背景变透明）；
//   2. 按 macOS 图标网格放进 1024×1024 画布的 824×824 主体里，加上系统图标那样的投影；
//   3. 另外输出一张小图给网页设置台当 logo / 标签页图标。
//
// 用法：swiftc icon.swift -framework AppKit -o icon && ./icon 原图.png 输出1024.png [网页logo.png]
import AppKit

let argv = Array(CommandLine.arguments.dropFirst())
guard argv.count >= 2, let src = NSImage(contentsOfFile: argv[0])?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    FileHandle.standardError.write("用法：icon 原图.png 输出1024.png [网页logo.png]\n".data(using: .utf8)!)
    exit(1)
}
let pngOut = argv[1]
let webOut = argv.count > 2 ? argv[2] : nil

// 原图里圆角方块的边，逐行逐列量出来的（按 1254 宽的原图，y 向下；原图换了尺寸按比例换算）：
// 左 91、右 1161、上 83、下 1167；上面两个角半径约 284，下面两个角约 308（底边有一点厚度）。
// 整体往里收 4 像素，不带出背景的灰边和阴影。
let k = CGFloat(src.width) / 1254
let inset: CGFloat = 4
let L = (91 + inset) * k, R = (1161 - inset) * k, T = (83 + inset) * k, B = (1167 - inset) * k
let rTop = (284 - inset) * k, rBottom = (308 - inset) * k

/// 原图里那块圆角方块的轮廓（原图坐标，y 向下）。
let outline: CGPath = {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: L + rTop, y: T))
    p.addLine(to: CGPoint(x: R - rTop, y: T))
    p.addArc(center: CGPoint(x: R - rTop, y: T + rTop), radius: rTop, startAngle: -.pi / 2, endAngle: 0, clockwise: false)
    p.addLine(to: CGPoint(x: R, y: B - rBottom))
    p.addArc(center: CGPoint(x: R - rBottom, y: B - rBottom), radius: rBottom, startAngle: 0, endAngle: .pi / 2, clockwise: false)
    p.addLine(to: CGPoint(x: L + rBottom, y: B))
    p.addArc(center: CGPoint(x: L + rBottom, y: B - rBottom), radius: rBottom, startAngle: .pi / 2, endAngle: .pi, clockwise: false)
    p.addLine(to: CGPoint(x: L, y: T + rTop))
    p.addArc(center: CGPoint(x: L + rTop, y: T + rTop), radius: rTop, startAngle: .pi, endAngle: .pi * 1.5, clockwise: false)
    p.closeSubpath()
    return p
}()

/// 原图坐标（y 向下）→ 目标画布里 rect 的坐标（y 向上），让圆角方块正好填满 rect。
func mapping(into rect: CGRect) -> CGAffineTransform {
    let sx = rect.width / (R - L), sy = rect.height / (B - T)
    return CGAffineTransform(a: sx, b: 0, c: 0, d: -sy, tx: rect.minX - L * sx, ty: rect.maxY + T * sy)
}
func bodyPath(in rect: CGRect) -> CGPath {
    var t = mapping(into: rect)
    return outline.copy(using: &t)!
}

let space = CGColorSpace(name: CGColorSpace.sRGB)!
func canvas(_ size: Int) -> CGContext {
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.interpolationQuality = .high
    return ctx
}
/// 把原图里的圆角方块画进 body（目标画布坐标，原点在左下）。
func drawBody(_ ctx: CGContext, into body: CGRect) {
    let sx = body.width / (R - L), sy = body.height / (B - T)
    let W = CGFloat(src.width), H = CGFloat(src.height)
    ctx.saveGState()
    ctx.addPath(bodyPath(in: body))
    ctx.clip()
    // 原图第 T 行对齐 body 的上边、第 L 列对齐左边
    ctx.draw(src, in: CGRect(x: body.minX - L * sx, y: body.maxY + T * sy - H * sy, width: W * sx, height: H * sy))
    ctx.restoreGState()
}
func save(_ ctx: CGContext, _ path: String) {
    let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
    try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
    print("wrote \(path)")
}

// 1024 应用图标：主体 824×824，四周留给投影
let icon = canvas(1024)
let body = CGRect(x: 100, y: 100, width: 824, height: 824)
icon.saveGState()
icon.setShadow(offset: CGSize(width: 0, height: -12), blur: 26, color: CGColor(gray: 0, alpha: 0.26))
icon.beginTransparencyLayer(auxiliaryInfo: nil)
drawBody(icon, into: body)
icon.endTransparencyLayer()
icon.restoreGState()
// 白色图标在白色桌面上容易"化开"：沿边缘描一圈极淡的灰
icon.addPath(bodyPath(in: body.insetBy(dx: 0.5, dy: 0.5)))
icon.setStrokeColor(CGColor(gray: 0, alpha: 0.08))
icon.setLineWidth(1.5)
icon.strokePath()
save(icon, pngOut)

// 网页 logo：只要圆角方块本身（不留网格边距，阴影交给 CSS）
if let webOut {
    let web = canvas(256)
    drawBody(web, into: CGRect(x: 0, y: 0, width: 256, height: 256))
    save(web, webOut)
}
