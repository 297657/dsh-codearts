/**
 * 零依赖二维码生成（圆点：手机上装插件不跑 npm install，不能依赖外部包）。
 *
 * 矩阵由内嵌的 MIT 库 `vendor-qrcode.cjs`（Kazuhiko Arase 的
 * qrcode-generator）计算，SVG 与 PNG 都在本文件里自己拼：
 * - SVG：给设置页直接内联显示；
 * - PNG：写进手机相册，供微信「扫一扫 → 相册」识别。
 *
 * PNG 用 1 位灰度 + zlib 压缩（Node 自带 zlib），避免引入 pngjs。
 */

import { createRequire } from 'node:module'
import { deflateSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const qrcode = require('./vendor-qrcode.cjs')

const DEFAULT_MARGIN = 2 // 静默区，单位是「模块」
const DEFAULT_SCALE = 8 // 每个模块放大成多少像素

/** 生成二维码矩阵：返回 { count, dark(x, y) }。 */
function matrixOf(text) {
  const code = qrcode(0, 'M') // typeNumber 0 = 自动选版本，M 级纠错
  code.addData(text)
  code.make()
  const count = code.getModuleCount()
  return {
    count,
    dark: (x, y) => code.isDark(x, y),
  }
}

/** 生成内联 SVG 字符串（设置页直接显示）。 */
export function qrSvg(text, { margin = DEFAULT_MARGIN, scale = 6, dark = '#000', light = '#fff' } = {}) {
  const { count, dark: isDark } = matrixOf(text)
  const size = (count + margin * 2) * scale
  const parts = []
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" `
      + `viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">`,
    `<rect width="${size}" height="${size}" fill="${light}"/>`,
  )
  let path = ''
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) {
      if (!isDark(x, y)) continue
      const px = (x + margin) * scale
      const py = (y + margin) * scale
      path += `M${px} ${py}h${scale}v${scale}h-${scale}z`
    }
  }
  if (path !== '') parts.push(`<path d="${path}" fill="${dark}"/>`)
  parts.push('</svg>')
  return parts.join('')
}

/** 最小 PNG 编码：1 位灰度 → 8 位灰度（写相册用）。 */
function encodePng(width, height, grayAt) {
  const rowBytes = width + 1 // 每行开头一个 filter 字节
  const raw = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y += 1) {
    const base = y * rowBytes
    raw[base] = 0 // filter: None
    for (let x = 0; x < width; x += 1) {
      raw[base + 1 + x] = grayAt(x, y) ? 0x00 : 0xff
    }
  }
  const idat = deflateSync(raw)

  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const typeBuf = Buffer.from(type, 'ascii')
    const body = Buffer.concat([typeBuf, data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0, 0)
    return Buffer.concat([len, body, crc])
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // color type: grayscale
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

let crcTable = null
function crc32(buf) {
  if (crcTable === null) {
    crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** 生成 PNG Buffer（写相册用）。 */
export function qrPng(text, { margin = DEFAULT_MARGIN, scale = DEFAULT_SCALE } = {}) {
  const { count, dark } = matrixOf(text)
  const size = (count + margin * 2) * scale
  return encodePng(size, size, (x, y) => {
    const mx = Math.floor(x / scale) - margin
    const my = Math.floor(y / scale) - margin
    if (mx < 0 || my < 0 || mx >= count || my >= count) return false
    return dark(mx, my)
  })
}
