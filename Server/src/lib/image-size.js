/**
 * 从图片字节里读出宽高 —— **不引依赖，只看头部**
 * ---------------------------------------------------------------------------
 * 为什么需要：图床对「这张图已经不在了」有两种回法，都很阴：
 *   · **200 + 1×1 的透明 GIF/PNG**（占位图）—— `res.ok` 是 true，magic bytes 也对，
 *     我们的 sniffImage 认它是合法图片，于是存进缓存、前端 `onerror` 永远不触发，
 *     结果就是用户看到的「链接有效、请求成功、但是一片空白」
 *   · **200 + 极小占位 JPEG**（几百字节的灰块）
 * 只判「是不是图片」不够，还要判「是不是一张**真图**」—— 那就是尺寸。
 *
 * 手动解析而不是引 sharp/jimp：只要 40 行，而那两个一个要编译原生模块、
 * 一个要带几 MB 的 wasm，为了一张海报的宽高不值得。
 *
 * 支持的格式 = 我们可能收到的全部：JPEG / PNG / GIF / WebP（AVIF 暂时返回 null，
 * 尺寸未知就当它是好图，不要因为解析不了就误杀）。
 */

/** JPEG：一路跳段找 SOF（0xC0~0xCF，排除 C4/C8/CC 那几个不是 SOF 的） */
function jpegSize(buf) {
  let offset = 2
  const len = buf.length
  while (offset + 9 < len) {
    if (buf[offset] !== 0xff) return null
    const marker = buf[offset + 1]
    // 段长（big-endian），含自身两字节
    const segLen = buf.readUInt16BE(offset + 2)
    if (segLen < 2) return null
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      // SOF: FF Cx | len(2) | precision(1) | height(2) | width(2)
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) }
    }
    offset += 2 + segLen
  }
  return null
}

/** PNG：IHDR 固定在第 16 字节（8 签名 + 4 长度 + 4 "IHDR"） */
function pngSize(buf) {
  if (buf.length < 24) return null
  if (buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** GIF：逻辑屏幕宽高（小端） */
function gifSize(buf) {
  if (buf.length < 10) return null
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
}

/** WebP：三个变体（有损 VP8 / 无损 VP8L / 扩展 VP8X）各读各的 */
function webpSize(buf) {
  if (buf.length < 30) return null
  const chunk = buf.subarray(12, 16).toString('latin1')
  if (chunk === 'VP8 ') {
    // 关键帧起始码 9D 01 2A 之后是宽高（各 2 字节，低 14 位有效）
    const start = buf.indexOf(Buffer.from([0x9d, 0x01, 0x2a]))
    if (start < 0 || start + 7 > buf.length) return null
    return { width: buf.readUInt16LE(start + 3) & 0x3fff, height: buf.readUInt16LE(start + 5) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    const width = buf.readUIntLE(24, 3) + 1
    const height = buf.readUIntLE(27, 3) + 1
    return { width, height }
  }
  return null
}

/**
 * 图片字节 → `{width, height}`；认不出返回 null（**不要当成坏图**）
 * @param {Buffer} buf
 * @returns {{width:number,height:number}|null}
 */
export function imageSizeOf(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null
  try {
    if (buf[0] === 0xff && buf[1] === 0xd8) return jpegSize(buf)
    if (buf[0] === 0x89 && buf[1] === 0x50) return pngSize(buf)
    if (buf[0] === 0x47 && buf[1] === 0x49) return gifSize(buf)
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF') return webpSize(buf)
    return null
  } catch {
    return null
  }
}

/**
 * 这张图小得不像一张海报（占位图 / 1×1 像素 / 灰块）
 * ---------------------------------------------------------------------------
 * 阈值 120：首页卡片最窄也有 130px 宽，缩略图也远大于它。
 * **认不出尺寸时一律返回 false**（宁可放过，不要因为解析不了就丢一张好图）。
 * @param {Buffer} buf
 * @param {number} [min=120]
 */
export function isPlaceholderImage(buf, min = 120) {
  const size = imageSizeOf(buf)
  if (!size) return false
  if (!size.width || !size.height) return true
  return size.width < min || size.height < min
}
