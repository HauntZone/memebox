/**
 * PNG 无损重编码 + 图片格式识别。纯逻辑，没有任何平台依赖。
 *
 * 和 pngWriter.encodePng 的关系：那一个是「任意 RGBA 一定能写出 PNG」的保底实现，
 * 固定 filter 0、zlib 默认档、只写 0/4/6 三种颜色类型 —— 被幻影坦克等工具共用，
 * 不能为了压缩去改它的默认行为。这里另起一套编码器，专门做「尽量小」：
 *   - 按内容选 0/2/4/6（多一个 RGB：不透明的彩色图不该背 alpha 那 25% 体积）
 *   - 色数 ≤ 256 时转调色板 + 最低位深（1/2/4/8 位）
 *   - 逐行自适应选择 PNG 的 5 种过滤器
 *   - zlib 6（快速）/ 9（最佳）
 *
 * **每个候选都必须解码回来和原图逐字节比对**（verifyPixels）。无损是这个工具的
 * 全部卖点；调色板打包 / 行过滤只要错一位，肉眼往往看不出来，跳过校验等于把
 * 静默 bug 卖给用户。校验不过就退回原图，绝不输出。
 *
 * 元数据策略见 collectPreserved：tEXt 等原字节照抄（光棱坦克的显形参数就在里面，
 * 而且它是没有 keyword\0 前缀的裸文本，不能解析重写），颜色类型相关的
 * hIST/bKGD/sBIT 丢弃，iCCP 只在灰度/RGB 家族不变时保留。
 */

import { deflate } from './pako.js'
import { decodePng } from './pngReader.js'
import { makeChunk } from './pngWriter.js'

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

export const COMPRESS_LIMITS = {
	// 解码一次 RGBA 就要 ~24MB（6MP），校验还要再解一次；再大手机容易 OOM。
	hardMaxPixels: 6000000,
	// 最佳档在这个像素数以上自动降成快速档，免得一张大图在手机上转几十秒。
	// 实测 1024×1024 高熵图 zlib 9 桌面要 4.6s，而 zlib 6 只要 0.6s（差 8 倍），
	// 手机还要再慢几倍；1M 像素是「等待还能接受」的保守界线。
	softMaxPixels: 1000000
}

// 与 pngReader 保持一致：16 位不在这里做「降到 8 位」的有损转换。
const ALLOWED_DEPTHS = { 0: [1, 2, 4, 8], 2: [8], 3: [1, 2, 4, 8], 4: [8], 6: [8] }

// 已知的 critical chunk。除此之外首字母大写的块一律拒绝 —— 丢掉了可能损坏图像。
const KNOWN_CRITICAL = { IHDR: true, PLTE: true, IDAT: true, IEND: true }
// 这几个块的含义依赖颜色类型 / 调色板，重编码后不再成立，直接丢弃。
const DROP_CHUNKS = { hIST: true, bKGD: true, sBIT: true }
// 必须排在 PLTE 之前的块。
const SPACE_CHUNKS = { cHRM: true, gAMA: true, iCCP: true, sRGB: true }
// 与颜色类型无关、可以原样保留的已知块。
const KEEP_CHUNKS = {
	tEXt: true,
	zTXt: true,
	iTXt: true,
	pHYs: true,
	gAMA: true,
	cHRM: true,
	sRGB: true,
	tIME: true,
	sPLT: true,
	eXIf: true
}

function failure(reason, message) {
	return { ok: false, reason, message }
}

function readUint32(bytes, offset) {
	return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function writeUint32(target, offset, value) {
	target[offset] = (value >>> 24) & 0xff
	target[offset + 1] = (value >>> 16) & 0xff
	target[offset + 2] = (value >>> 8) & 0xff
	target[offset + 3] = value & 0xff
}

function paeth(a, b, c) {
	const p = a + b - c
	const pa = Math.abs(p - a)
	const pb = Math.abs(p - b)
	const pc = Math.abs(p - c)
	if (pa <= pb && pa <= pc) return a
	if (pb <= pc) return b
	return c
}

function describe(error) {
	if (!error) return '未知错误'
	return error.message || String(error)
}

function isGrayColorType(colorType) {
	return colorType === 0 || colorType === 4
}

/**
 * 看文件头判断格式，不解析像素。
 * 返回值：'png' | 'jpeg' | 'gif' | 'webp' | 'unknown'
 */
export function detectImageFormat(bytes) {
	if (!bytes || bytes.length < 4) return 'unknown'
	if (
		bytes[0] === SIGNATURE[0] &&
		bytes[1] === SIGNATURE[1] &&
		bytes[2] === SIGNATURE[2] &&
		bytes[3] === SIGNATURE[3]
	) {
		return 'png'
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'gif'
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 && // R
		bytes[1] === 0x49 && // I
		bytes[2] === 0x46 && // F
		bytes[3] === 0x46 && // F
		bytes[8] === 0x57 && // W
		bytes[9] === 0x45 && // E
		bytes[10] === 0x42 && // B
		bytes[11] === 0x50 // P
	) {
		return 'webp'
	}
	return 'unknown'
}

/**
 * 结构解析：签名 + 所有 chunk。不校验 CRC（和 pngReader 一致），只保证不会越界读。
 * 返回的 chunks 里 data 是输入字节的视图，只读使用。
 */
export function parsePng(bytes) {
	if (!bytes || bytes.length < 8) return failure('not-png', '不是 PNG 文件')
	for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return failure('not-png', '不是 PNG 文件')

	let width = 0
	let height = 0
	let bitDepth = 0
	let colorType = -1
	let interlace = 0
	let animated = false
	let hasIhdr = false
	let hasIdat = false
	let closed = false
	let palette = null
	let transparency = null
	const chunks = []

	let pos = 8
	while (pos + 12 <= bytes.length) {
		const size = readUint32(bytes, pos)
		// 长度字段不合法就直接放弃，避免越界读
		if (size > bytes.length - pos - 12) return failure('corrupt', 'PNG 数据不完整')
		const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7])
		const data = bytes.subarray(pos + 8, pos + 8 + size)
		chunks.push({ type, data })

		if (type === 'IHDR') {
			if (size < 13) return failure('corrupt', 'PNG 文件头不完整')
			width = readUint32(data, 0)
			height = readUint32(data, 4)
			bitDepth = data[8]
			colorType = data[9]
			interlace = data[12]
			hasIhdr = true
		} else if (type === 'PLTE') {
			palette = data
		} else if (type === 'tRNS') {
			transparency = data
		} else if (type === 'IDAT') {
			hasIdat = true
		} else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
			animated = true
		} else if (!KNOWN_CRITICAL[type] && (type.charCodeAt(0) & 0x20) === 0) {
			// 首字母大写 = critical；不认识的 critical 块不能静默丢
			return failure('unsupported-chunk', 'PNG 里有不认识的必需数据块：' + type)
		}

		pos += 12 + size
		if (type === 'IEND') {
			closed = true
			break
		}
	}

	if (!hasIhdr) return failure('corrupt', 'PNG 缺少文件头')
	if (!closed) return failure('corrupt', 'PNG 数据不完整')
	if (!width || !height) return failure('corrupt', 'PNG 尺寸不合法')

	return {
		ok: true,
		width,
		height,
		bitDepth,
		colorType,
		interlace,
		animated,
		hasIdat,
		palette,
		transparency,
		chunks
	}
}

/**
 * 只解析头部、不解码像素，给页面显示源图信息用。结构合法就 ok:true，
 * 即使它是 APNG / 16 位 —— 「能不能压」由 optimizePng 判断。
 */
export function analyzePng(bytes) {
	const parsed = parsePng(bytes)
	if (!parsed.ok) return parsed
	return {
		ok: true,
		width: parsed.width,
		height: parsed.height,
		colorType: parsed.colorType,
		bitDepth: parsed.bitDepth,
		interlace: parsed.interlace,
		animated: parsed.animated,
		sourceBytes: bytes.length
	}
}

function checkUsable(parsed) {
	if (parsed.animated) return ['animated', '动图 PNG（APNG）暂不支持']
	if (parsed.interlace !== 0) return ['interlaced', '隔行扫描的 PNG 暂不支持']
	const depths = ALLOWED_DEPTHS[parsed.colorType]
	if (!depths || depths.indexOf(parsed.bitDepth) === -1) {
		return ['unsupported-bit-depth', '暂不支持这种颜色类型 / 位深组合']
	}
	if (parsed.width * parsed.height > COMPRESS_LIMITS.hardMaxPixels) {
		return ['too-large', '图片超过 600 万像素，暂不支持']
	}
	if (!parsed.hasIdat) return ['corrupt', 'PNG 里没有图像数据']
	return null
}

/**
 * 把 PNG 重新编码成更小的无损 PNG。
 * options: { mode: 'fast'|'best', allowPalette: false }（默认 fast、允许调色板）
 *
 * 成功：{ ok:true, bytes, before, after, optimized, strategy, colorType, bitDepth,
 *         paletteSize, level, note }
 * 失败：{ ok:false, reason, message }
 *
 * 没有收益时仍然是 ok:true，只是 optimized:false 且 bytes 是原图。
 */
export function optimizePng(bytes, options) {
	const opts = options || {}
	const parsed = parsePng(bytes)
	if (!parsed.ok) return parsed

	const problem = checkUsable(parsed)
	if (problem) return failure(problem[0], problem[1])

	const pixels = parsed.width * parsed.height
	let level = opts.mode === 'best' ? 9 : 6
	let note = ''
	if (opts.mode === 'best' && pixels > COMPRESS_LIMITS.softMaxPixels) {
		level = 6
		note = '图片较大，本次自动使用快速压缩'
	}

	const image = decodePng(bytes)
	if (!image) return failure('decode-failed', 'PNG 像素解码失败')

	const candidates = []
	try {
		const truecolor = buildTruecolorCandidate(image)
		const first = encodeCandidate(image, truecolor, parsed, level)
		if (first) candidates.push(first)

		if (opts.allowPalette !== false) {
			const palette = buildPaletteCandidate(image, 256)
			if (palette) {
				const second = encodeCandidate(image, palette, parsed, level)
				if (second) candidates.push(second)
			}
		}
	} catch (error) {
		return failure('encode-failed', 'PNG 重编码失败：' + describe(error))
	}

	let best = null
	for (let i = 0; i < candidates.length; i++) {
		if (!best || candidates[i].bytes.length < best.bytes.length) best = candidates[i]
	}

	if (!best) {
		return {
			ok: true,
			bytes: exactBytes(bytes),
			before: bytes.length,
			after: bytes.length,
			optimized: false,
			strategy: 'kept-original',
			colorType: parsed.colorType,
			bitDepth: parsed.bitDepth,
			paletteSize: 0,
			level,
			note: note || '重编码没有通过无损校验，已保留原图'
		}
	}

	if (best.bytes.length >= bytes.length) {
		return {
			ok: true,
			bytes: exactBytes(bytes),
			before: bytes.length,
			after: bytes.length,
			optimized: false,
			strategy: 'kept-original',
			colorType: parsed.colorType,
			bitDepth: parsed.bitDepth,
			paletteSize: 0,
			level,
			note: note || '这张图已经接近最优，再压也不会更小'
		}
	}

	return {
		ok: true,
		bytes: best.bytes,
		before: bytes.length,
		after: best.bytes.length,
		optimized: true,
		strategy: strategyOf(best.colorType),
		colorType: best.colorType,
		bitDepth: best.bitDepth,
		paletteSize: best.paletteSize,
		level,
		note
	}
}

function strategyOf(colorType) {
	if (colorType === 0) return 'gray'
	if (colorType === 2) return 'rgb'
	if (colorType === 3) return 'palette'
	if (colorType === 4) return 'gray-alpha'
	return 'rgba'
}

/**
 * 小程序写文件用的是 bytes.buffer，视图（subarray）会写进整个底层缓冲区。
 * 保底返回一个 byteOffset 为 0、长度精确的独立 Uint8Array。
 */
function exactBytes(bytes) {
	if (bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.length) return bytes
	const copy = new Uint8Array(bytes.length)
	copy.set(bytes)
	return copy
}

/**
 * 候选 A：按内容确定性地选颜色类型。不是搜索 —— 给定 RGBA，最省的表示是唯一的。
 * 扫描尽量提前退出，大照片不会全量扫三遍。
 */
export function buildTruecolorCandidate(image) {
	const width = image.width
	const height = image.height
	const data = image.data
	const total = width * height

	let gray = true
	let alpha = false
	for (let p = 0; p < total; p++) {
		const i = p * 4
		if (gray && (data[i] !== data[i + 1] || data[i] !== data[i + 2])) gray = false
		if (data[i + 3] !== 255) alpha = true
		if (!gray && alpha) break
	}

	let colorType
	let channels
	if (gray && alpha) {
		colorType = 4
		channels = 2
	} else if (gray) {
		colorType = 0
		channels = 1
	} else if (alpha) {
		colorType = 6
		channels = 4
	} else {
		colorType = 2
		channels = 3
	}

	const rowBytes = width * channels
	const raw = new Uint8Array(rowBytes * height)
	if (colorType === 6) {
		raw.set(data.subarray(0, rowBytes * height))
	} else {
		for (let y = 0; y < height; y++) {
			let d = y * rowBytes
			let s = y * width * 4
			if (colorType === 0) {
				for (let x = 0; x < width; x++, s += 4) raw[d++] = data[s]
			} else if (colorType === 4) {
				for (let x = 0; x < width; x++, s += 4) {
					raw[d++] = data[s]
					raw[d++] = data[s + 3]
				}
			} else {
				for (let x = 0; x < width; x++, s += 4) {
					raw[d++] = data[s]
					raw[d++] = data[s + 1]
					raw[d++] = data[s + 2]
				}
			}
		}
	}

	return {
		colorType,
		bitDepth: 8,
		channels,
		raw,
		rowBytes,
		bpp: channels,
		palette: null,
		transparency: null,
		paletteSize: 0
	}
}

/**
 * 候选 B：调色板。只有不同 RGBA 色数 ≤ 256 时才成立。
 * 注意：alpha=0 但 RGB 不同的像素必须算两个条目 —— 按视觉去重就不是逐字节无损了。
 * 色数超过上限立刻放弃，大照片不会建巨大的表。
 */
export function buildPaletteCandidate(image, maxColors) {
	const width = image.width
	const height = image.height
	const data = image.data
	const total = width * height
	const counts = new Map()

	for (let p = 0; p < total; p++) {
		const i = p * 4
		const key = ((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]) >>> 0
		const count = counts.get(key)
		if (count === undefined) {
			if (counts.size >= maxColors) return null
			counts.set(key, 1)
		} else {
			counts.set(key, count + 1)
		}
	}
	if (!counts.size) return null

	const entries = []
	counts.forEach((count, key) => entries.push({ key, count }))
	// 次数降序、同频按打包值升序 —— 保证同一张图每次跑出的调色板完全一样。
	entries.sort((a, b) => b.count - a.count || a.key - b.key)

	const palette = new Uint8Array(entries.length * 3)
	const alpha = new Uint8Array(entries.length)
	const indexOf = new Map()
	for (let i = 0; i < entries.length; i++) {
		const key = entries[i].key
		palette[i * 3] = (key >>> 24) & 0xff
		palette[i * 3 + 1] = (key >>> 16) & 0xff
		palette[i * 3 + 2] = (key >>> 8) & 0xff
		alpha[i] = key & 0xff
		indexOf.set(key, i)
	}

	const bitDepth = entries.length <= 2 ? 1 : entries.length <= 4 ? 2 : entries.length <= 16 ? 4 : 8
	const rowBytes = Math.ceil((width * bitDepth) / 8)
	const raw = new Uint8Array(rowBytes * height)

	for (let y = 0; y < height; y++) {
		const row = y * rowBytes
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4
			const key = ((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]) >>> 0
			const index = indexOf.get(key)
			if (bitDepth === 8) {
				raw[row + x] = index
			} else {
				// PNG 的亚字节样本是 MSB-first：像素 0 占第一个字节的高位。
				const off = x * bitDepth
				raw[row + (off >> 3)] |= index << (8 - bitDepth - (off & 7))
			}
		}
	}

	// tRNS 只写到最后一个非 255 的 alpha；尾部连续的 255 可以省掉。
	let trnsLength = alpha.length
	while (trnsLength > 0 && alpha[trnsLength - 1] === 255) trnsLength--

	return {
		colorType: 3,
		bitDepth,
		channels: 1,
		raw,
		rowBytes,
		bpp: 1,
		palette,
		transparency: trnsLength ? alpha.subarray(0, trnsLength) : null,
		paletteSize: entries.length
	}
}

/**
 * 逐行自适应过滤。评分用「有符号绝对值之和」：PNG 的过滤结果按字节存，
 * 接近 0 或接近 255 都意味着小差值；用无符号和会把 255 当成大数，选错过滤器。
 * 平局取小编号，保证结果可复现。每行只用 5 条 rowBytes 的临时缓冲，不复制整图。
 */
export function filterRows(raw, rowBytes, height, bpp) {
	const out = new Uint8Array(height * (rowBytes + 1))
	const buffers = [
		new Uint8Array(rowBytes),
		new Uint8Array(rowBytes),
		new Uint8Array(rowBytes),
		new Uint8Array(rowBytes),
		new Uint8Array(rowBytes)
	]
	const scores = new Float64Array(5)

	for (let y = 0; y < height; y++) {
		const row = y * rowBytes
		const prev = row - rowBytes
		scores.fill(0)

		for (let i = 0; i < rowBytes; i++) {
			const x = raw[row + i]
			const a = i >= bpp ? raw[row + i - bpp] : 0
			const b = y > 0 ? raw[prev + i] : 0
			const c = y > 0 && i >= bpp ? raw[prev + i - bpp] : 0

			const f0 = x
			const f1 = (x - a) & 0xff
			const f2 = (x - b) & 0xff
			const f3 = (x - ((a + b) >> 1)) & 0xff
			const f4 = (x - paeth(a, b, c)) & 0xff

			buffers[0][i] = f0
			buffers[1][i] = f1
			buffers[2][i] = f2
			buffers[3][i] = f3
			buffers[4][i] = f4

			scores[0] += f0 < 128 ? f0 : 256 - f0
			scores[1] += f1 < 128 ? f1 : 256 - f1
			scores[2] += f2 < 128 ? f2 : 256 - f2
			scores[3] += f3 < 128 ? f3 : 256 - f3
			scores[4] += f4 < 128 ? f4 : 256 - f4
		}

		let bestFilter = 0
		for (let f = 1; f < 5; f++) {
			if (scores[f] < scores[bestFilter]) bestFilter = f
		}
		const target = y * (rowBytes + 1)
		out[target] = bestFilter
		out.set(buffers[bestFilter], target + 1)
	}

	return out
}

function encodeCandidate(image, plan, parsed, level) {
	const filtered = filterRows(plan.raw, plan.rowBytes, image.height, plan.bpp)
	// 过滤结果已经拿到，原始行缓冲可以提前释放，降低峰值内存
	plan.raw = null

	let idat
	try {
		// 必须是 deflate（带 zlib 头 + adler32），不是 deflateRaw
		idat = deflate(filtered, { level })
	} catch (error) {
		return null
	}

	const png = writePng(image, plan, parsed, idat)
	if (!verifyPixels(image, png)) return null

	return {
		bytes: png,
		colorType: plan.colorType,
		bitDepth: plan.bitDepth,
		paletteSize: plan.paletteSize || 0
	}
}

/** 无损校验：把候选重新解码，和原图 RGBA 逐字节比对。 */
function verifyPixels(image, pngBytes) {
	const decoded = decodePng(pngBytes)
	if (!decoded) return false
	if (decoded.width !== image.width || decoded.height !== image.height) return false
	const source = image.data
	const result = decoded.data
	if (source.length !== result.length) return false
	for (let i = 0; i < source.length; i++) {
		if (source[i] !== result[i]) return false
	}
	return true
}

/**
 * 元数据保留策略：
 * - tEXt/zTXt/iTXt/pHYs/gAMA/cHRM/sRGB/tIME 原字节照抄；
 * - iCCP 只在灰度/RGB 家族不变时保留（跨家族套错配置文件会让颜色失真）；
 * - hIST/bKGD/sBIT 丢弃；
 * - 未知的 ancillary 块只在 safe-to-copy 位置位时保留。
 * 块序按规范重新排：前置色彩块 → PLTE → tRNS → 其它 → IDAT → 尾部 → IEND。
 */
function collectPreserved(parsed, sourceGray, outputGray) {
	const space = []
	const before = []
	const after = []
	let seenIdat = false

	for (let i = 0; i < parsed.chunks.length; i++) {
		const chunk = parsed.chunks[i]
		const type = chunk.type
		if (type === 'IHDR' || type === 'PLTE' || type === 'tRNS' || type === 'IEND') continue
		if (type === 'IDAT') {
			seenIdat = true
			continue
		}
		if (DROP_CHUNKS[type]) continue

		let keep
		if (type === 'iCCP') {
			keep = sourceGray === outputGray
		} else if (KEEP_CHUNKS[type]) {
			keep = true
		} else {
			// 块名第 4 个字符小写 = safe-to-copy
			keep = (type.charCodeAt(3) & 0x20) !== 0
		}
		if (!keep) continue

		if (seenIdat) after.push(chunk)
		else if (SPACE_CHUNKS[type]) space.push(chunk)
		else before.push(chunk)
	}

	return { space, before, after }
}

function writePng(image, plan, parsed, idat) {
	const ihdr = new Uint8Array(13)
	writeUint32(ihdr, 0, image.width)
	writeUint32(ihdr, 4, image.height)
	ihdr[8] = plan.bitDepth
	ihdr[9] = plan.colorType
	// 压缩方法 / 过滤方法 / 隔行都保持 0（后面的字节本来就是 0）

	const preserved = collectPreserved(parsed, isGrayColorType(parsed.colorType), isGrayColorType(plan.colorType))

	const parts = [new Uint8Array(SIGNATURE), makeChunk('IHDR', ihdr)]
	for (let i = 0; i < preserved.space.length; i++) {
		parts.push(makeChunk(preserved.space[i].type, preserved.space[i].data))
	}
	if (plan.palette) parts.push(makeChunk('PLTE', plan.palette))
	if (plan.transparency) parts.push(makeChunk('tRNS', plan.transparency))
	for (let i = 0; i < preserved.before.length; i++) {
		parts.push(makeChunk(preserved.before[i].type, preserved.before[i].data))
	}
	parts.push(makeChunk('IDAT', idat))
	for (let i = 0; i < preserved.after.length; i++) {
		parts.push(makeChunk(preserved.after[i].type, preserved.after[i].data))
	}
	parts.push(makeChunk('IEND', new Uint8Array(0)))

	let total = 0
	for (let i = 0; i < parts.length; i++) total += parts[i].length
	// 分配独立的精确长度缓冲：小程序写文件直接拿 bytes.buffer
	const out = new Uint8Array(total)
	let offset = 0
	for (let i = 0; i < parts.length; i++) {
		out.set(parts[i], offset)
		offset += parts[i].length
	}
	return out
}
