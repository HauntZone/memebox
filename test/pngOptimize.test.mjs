/**
 * pngOptimize.js / pngReader.js 的纯逻辑测试。
 *
 * 跑法见 test/README.md：把 common/ 里的 pngOptimize.js、pngReader.js、pngWriter.js、
 * pako.js 和本文件复制到一个带 {"type":"module"} 的临时目录，再用
 * ELECTRON_RUN_AS_NODE=1 <VS Code 的 Code.exe> 执行。
 *
 * 这个文件是「无损」承诺的唯一证据：每个优化结果都用 decodePng 解回来逐字节比对，
 * 另外还用独立写的 PNG 构造器验证解码器对亚字节位深 / tRNS 的实现。
 */

import { deflate, inflate, inflateRaw } from './pako.js'
import { decodePng } from './pngReader.js'
import { encodePng, makeChunk, crc32, readPngText } from './pngWriter.js'
import {
	COMPRESS_LIMITS,
	detectImageFormat,
	analyzePng,
	parsePng,
	optimizePng,
	buildTruecolorCandidate,
	buildPaletteCandidate,
	filterRows
} from './pngOptimize.js'

let pass = 0
let fail = 0
function ok(name, cond, extra) {
	if (cond) {
		pass++
		console.log('  PASS  ' + name)
	} else {
		fail++
		console.log('  FAIL  ' + name + (extra !== undefined ? '  -> ' + extra : ''))
	}
}
function eq(name, actual, expected) {
	ok(name + ' = ' + expected, actual === expected, 'got ' + actual)
}

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeImage(w, h, fn) {
	const data = new Uint8ClampedArray(w * h * 4)
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const p = (y * w + x) * 4
			const px = fn(x, y)
			data[p] = px[0]
			data[p + 1] = px[1]
			data[p + 2] = px[2]
			data[p + 3] = px.length > 3 ? px[3] : 255
		}
	}
	return { width: w, height: h, data }
}

function concat(parts) {
	let total = 0
	for (const part of parts) total += part.length
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}
	return out
}

function readU32(bytes, offset) {
	return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function writeU32(target, offset, value) {
	target[offset] = (value >>> 24) & 0xff
	target[offset + 1] = (value >>> 16) & 0xff
	target[offset + 2] = (value >>> 8) & 0xff
	target[offset + 3] = value & 0xff
}

function sameBytes(a, b) {
	if (!a || !b || a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
	return true
}

function sameImage(a, b) {
	if (!a || !b) return false
	if (a.width !== b.width || a.height !== b.height) return false
	return sameBytes(a.data, b.data)
}

/**
 * 独立构造 PNG。raw 是已经带 filter 字节的扫描线流（调用方负责），
 * 这样测试可以精确控制每种过滤器 / 位深。
 */
function buildPng(opts) {
	const ihdr = new Uint8Array(13)
	writeU32(ihdr, 0, opts.width)
	writeU32(ihdr, 4, opts.height)
	ihdr[8] = opts.bitDepth
	ihdr[9] = opts.colorType
	ihdr[12] = opts.interlace || 0
	const parts = [PNG_SIGNATURE, makeChunk('IHDR', ihdr)]
	if (opts.palette) parts.push(makeChunk('PLTE', opts.palette))
	if (opts.transparency) parts.push(makeChunk('tRNS', opts.transparency))
	for (const chunk of opts.before || []) parts.push(makeChunk(chunk.type, chunk.data))
	parts.push(makeChunk('IDAT', deflate(opts.raw || new Uint8Array(0), { level: 6 })))
	for (const chunk of opts.after || []) parts.push(makeChunk(chunk.type, chunk.data))
	parts.push(makeChunk('IEND', new Uint8Array(0)))
	return concat(parts)
}

/** 测试里独立实现的前向过滤，用来验证解码器的反过滤（含 bpp）。 */
function forwardFilter(orig, prev, bpp, filter) {
	const out = new Uint8Array(orig.length)
	for (let i = 0; i < orig.length; i++) {
		const x = orig[i]
		const a = i >= bpp ? orig[i - bpp] : 0
		const b = prev ? prev[i] : 0
		const c = prev && i >= bpp ? prev[i - bpp] : 0
		let predictor = 0
		if (filter === 1) predictor = a
		else if (filter === 2) predictor = b
		else if (filter === 3) predictor = (a + b) >> 1
		else if (filter === 4) {
			const p = a + b - c
			const pa = Math.abs(p - a)
			const pb = Math.abs(p - b)
			const pc = Math.abs(p - c)
			predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
		}
		out[i] = (x - predictor) & 0xff
	}
	return out
}

function chunkTypes(bytes) {
	const parsed = parsePng(bytes)
	return parsed.ok ? parsed.chunks.map((chunk) => chunk.type) : []
}

function findChunk(bytes, type) {
	const parsed = parsePng(bytes)
	if (!parsed.ok) return null
	for (const chunk of parsed.chunks) if (chunk.type === type) return chunk
	return null
}

function random(seed) {
	let state = seed >>> 0
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0
		return state / 4294967296
	}
}

// ============================================================
console.log('\n== 1. 格式识别与头部解析 ==')
{
	const image = makeImage(5, 3, (x, y) => [x * 40, y * 80, 10 * x + y])
	const png = encodePng(image)
	eq('PNG 魔数', detectImageFormat(png), 'png')
	eq('JPEG 魔数', detectImageFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'jpeg')
	eq('GIF 魔数', detectImageFormat(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'gif')
	eq(
		'WebP 魔数',
		detectImageFormat(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
		'webp'
	)
	eq('未知格式', detectImageFormat(Uint8Array.from([1, 2, 3, 4, 5])), 'unknown')

	const info = analyzePng(png)
	ok('analyzePng 成功', info.ok === true)
	eq('analyzePng 宽', info.width, 5)
	eq('analyzePng 高', info.height, 3)
	eq('analyzePng 位深', info.bitDepth, 8)
	eq('analyzePng 非动图', info.animated, false)

	ok('非 PNG 被 analyzePng 拒绝', analyzePng(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9])).ok === false)
	ok('空输入被拒绝', parsePng(null).ok === false)
	ok('截断的 PNG 被拒绝', parsePng(png.subarray(0, 20)).ok === false)
}

// ============================================================
console.log('\n== 2. 拒绝路径 ==')
{
	const image = makeImage(4, 2, (x) => [x * 50, 20, 30])
	const base = encodePng(image)
	const parsed = parsePng(base)

	// 在 IHDR 后插一个 acTL，模拟 APNG
	const ihdrChunk = makeChunk('IHDR', parsed.chunks[0].data)
	const idat = findChunk(base, 'IDAT')
	const iend = makeChunk('IEND', new Uint8Array(0))
	const apng = concat([
		PNG_SIGNATURE,
		ihdrChunk,
		makeChunk('acTL', new Uint8Array(8)),
		makeChunk('IDAT', idat.data),
		iend
	])
	const animated = optimizePng(apng)
	eq('APNG 被拒绝', animated.ok, false)
	eq('APNG reason', animated.reason, 'animated')

	// 隔行
	const interlaced = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		interlace: 1,
		raw: Uint8Array.from([0, 1, 2, 3, 4, 5, 6])
	})
	const interlaceResult = optimizePng(interlaced)
	eq('隔行被拒绝', interlaceResult.ok, false)
	eq('隔行 reason', interlaceResult.reason, 'interlaced')

	// 16 位
	const deep = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 16,
		raw: Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0])
	})
	const deepResult = optimizePng(deep)
	eq('16 位被拒绝', deepResult.ok, false)
	eq('16 位 reason', deepResult.reason, 'unsupported-bit-depth')

	// 超过像素上限：只靠 IHDR 判断，不解码
	const huge = buildPng({
		width: 100000,
		height: 100000,
		colorType: 2,
		bitDepth: 8,
		raw: new Uint8Array(1)
	})
	const hugeResult = optimizePng(huge)
	eq('超大图被拒绝', hugeResult.ok, false)
	eq('超大图 reason', hugeResult.reason, 'too-large')
	ok('上限是 600 万像素', COMPRESS_LIMITS.hardMaxPixels === 6000000)

	// 不认识的 critical 块
	const unknownCritical = concat([
		PNG_SIGNATURE,
		ihdrChunk,
		makeChunk('VpAg', new Uint8Array(1)),
		makeChunk('IDAT', idat.data),
		iend
	])
	const unknownResult = optimizePng(unknownCritical)
	eq('未知 critical 块被拒绝', unknownResult.ok, false)
	eq('未知 critical reason', unknownResult.reason, 'unsupported-chunk')
}

// ============================================================
console.log('\n== 3. 过滤器正反变换 ==')
{
	// RGBA（bpp=4），两行，每种过滤器都单独构造一遍
	const w = 3
	const h = 2
	const image = makeImage(w, h, (x, y) => [x * 70 + 5, y * 90 + 7, x * 13 + y * 31, 255])
	const rowBytes = w * 4
	const row0 = new Uint8Array(image.data.buffer, 0, rowBytes).slice()
	const row1 = new Uint8Array(image.data.buffer, rowBytes, rowBytes).slice()

	for (let filter = 0; filter <= 4; filter++) {
		const f0 = filter === 0 ? row0 : forwardFilter(row0, null, 4, filter)
		const f1 = filter === 0 ? row1 : forwardFilter(row1, row0, 4, filter)
		const raw = concat([Uint8Array.from([filter]), f0, Uint8Array.from([filter]), f1])
		const png = buildPng({ width: w, height: h, colorType: 6, bitDepth: 8, raw })
		const decoded = decodePng(png)
		ok('filter ' + filter + ' 解码成功', decoded !== null)
		ok('filter ' + filter + ' 像素一致', decoded !== null && sameImage(decoded, image))
	}

	// RGB（bpp=3）
	const rgbImage = makeImage(4, 1, (x) => [x * 60, 255 - x * 60, x * 17])
	const rgbOrig = new Uint8Array(12)
	for (let x = 0; x < 4; x++) {
		rgbOrig[x * 3] = rgbImage.data[x * 4]
		rgbOrig[x * 3 + 1] = rgbImage.data[x * 4 + 1]
		rgbOrig[x * 3 + 2] = rgbImage.data[x * 4 + 2]
	}
	const rgbFiltered = forwardFilter(rgbOrig, null, 3, 4)
	const rgbPng = buildPng({
		width: 4,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		raw: concat([Uint8Array.from([4]), rgbFiltered])
	})
	ok('RGB Paeth 解码一致', sameImage(decodePng(rgbPng), rgbImage))
}

// ============================================================
console.log('\n== 4. 有符号评分 ==')
{
	// 行 [150, 250]，bpp=1：
	//   filter 0: 150,250 -> 有符号 106+6=112，无符号 400
	//   filter 1: 150,100 -> 有符号 106+100=206，无符号 250
	// 无符号和会选 filter 1，有符号和会选 filter 0。必须选有符号的赢家。
	const raw = Uint8Array.from([150, 250])
	let unsigned0 = 0
	let unsigned1 = 0
	for (let i = 0; i < raw.length; i++) {
		const a = i >= 1 ? raw[i - 1] : 0
		unsigned0 += raw[i]
		unsigned1 += (raw[i] - a) & 0xff
	}
	ok('构造的用例里两种评分确实分歧', unsigned0 > unsigned1, unsigned0 + ' vs ' + unsigned1)

	const filtered = filterRows(raw, 2, 1, 1)
	eq('有符号评分选择 filter 0', filtered[0], 0)
	ok('line bytes 保留', filtered[1] === 150 && filtered[2] === 250)

	// 平局取小编号：全 0 行时 5 种过滤器成本都是 0
	const zeroRow = filterRows(new Uint8Array(4), 4, 1, 1)
	eq('平局取 filter 0', zeroRow[0], 0)
}

// ============================================================
console.log('\n== 5. 颜色类型选择 ==')
{
	const rgb = makeImage(3, 2, (x, y) => [x * 50 + 10, y * 70 + 20, 30])
	eq('彩色无 alpha -> type 2', buildTruecolorCandidate(rgb).colorType, 2)

	const rgba = makeImage(3, 2, (x) => [x * 50, 20, 30, x * 30])
	eq('彩色带 alpha -> type 6', buildTruecolorCandidate(rgba).colorType, 6)

	const gray = makeImage(3, 2, (x, y) => [x * 20 + y, x * 20 + y, x * 20 + y])
	eq('灰度无 alpha -> type 0', buildTruecolorCandidate(gray).colorType, 0)

	const grayAlpha = makeImage(3, 2, (x) => [x * 20, x * 20, x * 20, 255 - x * 40])
	eq('灰度带 alpha -> type 4', buildTruecolorCandidate(grayAlpha).colorType, 4)

	for (const [name, image] of [
		['rgb', rgb],
		['rgba', rgba],
		['gray', gray],
		['gray-alpha', grayAlpha]
	]) {
		const result = optimizePng(encodePng(image))
		ok(name + ' 优化成功', result.ok === true)
		ok(name + ' 优化后像素一致', sameImage(decodePng(result.bytes), image))
		if (result.optimized) eq(name + ' 输出类型', result.colorType, buildTruecolorCandidate(image).colorType)
	}
}

// ============================================================
console.log('\n== 6. 调色板位深边界 ==')
{
	function imageWithColors(count) {
		return makeImage(count, 1, (x) => [x & 0xff, (x >> 8) & 0xff, 7, 255])
	}
	const cases = [
		[1, 1],
		[2, 1],
		[3, 2],
		[4, 2],
		[5, 4],
		[16, 4],
		[17, 8],
		[256, 8]
	]
	for (const [count, expectedDepth] of cases) {
		const plan = buildPaletteCandidate(imageWithColors(count), 256)
		ok(count + ' 色能建调色板', plan !== null)
		if (plan) {
			eq(count + ' 色位深', plan.bitDepth, expectedDepth)
			eq(count + ' 色 PLTE 长度', plan.palette.length, count * 3)
			eq(count + ' 色条目数', plan.paletteSize, count)
		}
	}
	ok('257 色放弃调色板', buildPaletteCandidate(imageWithColors(257), 256) === null)
}

// ============================================================
console.log('\n== 7. MSB-first 打包与行填充 ==')
{
	// 黑（key 小）与白各 4 像素，同频 -> 按 key 升序，黑索引 0、白索引 1
	const pattern = [1, 0, 1, 0, 0, 1, 1, 0]
	const image = makeImage(8, 1, (x) => (pattern[x] ? [255, 255, 255, 255] : [0, 0, 0, 255]))
	const plan = buildPaletteCandidate(image, 256)
	eq('1 位索引打包为 0xA6', plan.raw[0], 0xa6)

	// 宽度 5、1 位：A 出现 3 次、B 出现 2 次 -> A 索引 0；[1,0,1,0,0] -> 0xA0
	const padded = makeImage(5, 1, (x) => {
		const bits = [1, 0, 1, 0, 0]
		return bits[x] ? [255, 255, 255, 255] : [0, 0, 0, 255]
	})
	const paddedPlan = buildPaletteCandidate(padded, 256)
	eq('末字节未用位为 0', paddedPlan.raw[0], 0xa0)
}

// ============================================================
console.log('\n== 8. tRNS 语义与截断 ==')
{
	// 不透明黑 3 个 + 透明红 1 个：黑索引 0、红索引 1 -> [255, 0]
	const mixed = makeImage(4, 1, (x) => (x < 3 ? [0, 0, 0, 255] : [255, 0, 0, 0]))
	const mixedPlan = buildPaletteCandidate(mixed, 256)
	ok('混合 alpha 有 tRNS', mixedPlan.transparency !== null)
	eq('tRNS 长度 2', mixedPlan.transparency.length, 2)
	eq('tRNS[0]', mixedPlan.transparency[0], 255)
	eq('tRNS[1]', mixedPlan.transparency[1], 0)

	// 透明红 3 个 + 不透明黑 1 个：红索引 0、黑索引 1 -> 截成 [0]
	const reverse = makeImage(4, 1, (x) => (x < 3 ? [255, 0, 0, 0] : [0, 0, 0, 255]))
	const reversePlan = buildPaletteCandidate(reverse, 256)
	eq('尾部 255 被截掉', reversePlan.transparency.length, 1)
	eq('截断后只剩 0', reversePlan.transparency[0], 0)

	const allOpaque = makeImage(3, 1, (x) => [x * 10, 20, 30, 255])
	ok('全不透明不写 tRNS', buildPaletteCandidate(allOpaque, 256).transparency === null)

	// 往返：带半透明的调色板图
	const semi = makeImage(6, 2, (x, y) => [x * 30, y * 60, 90, x * 20 + y * 40])
	const result = optimizePng(encodePng(semi))
	ok('半透明图优化成功', result.ok === true)
	ok('半透明图无损', sameImage(decodePng(result.bytes), semi))
}

// ============================================================
console.log('\n== 9. 透明像素严格保留 ==')
{
	// 两个 alpha=0 但 RGB 不同的像素不能合并
	const image = makeImage(2, 1, (x) => (x === 0 ? [255, 0, 0, 0] : [0, 255, 0, 0]))
	const plan = buildPaletteCandidate(image, 256)
	eq('透明但 RGB 不同的两个像素算两个条目', plan.paletteSize, 2)

	const result = optimizePng(encodePng(image))
	ok('优化后仍逐字节一致', sameImage(decodePng(result.bytes), image))
	const decoded = decodePng(result.bytes)
	ok('第一个透明像素保留 RGB', decoded.data[0] === 255 && decoded.data[1] === 0 && decoded.data[2] === 0 && decoded.data[3] === 0)
	ok('第二个透明像素保留 RGB', decoded.data[4] === 0 && decoded.data[5] === 255 && decoded.data[6] === 0 && decoded.data[7] === 0)
}

// ============================================================
console.log('\n== 10. 无损 fuzz ==')
{
	const generators = []
	for (let n = 0; n < 20; n++) {
		generators.push(n)
	}
	let allOk = true
	let allLossless = true
	let sizesOk = true
	for (let index = 0; index < generators.length; index++) {
		const seed = 1000 + index * 37
		const rnd = random(seed)
		const width = 1 + (index % 7)
		const height = 1 + ((index * 3) % 5)
		let image
		if (index % 5 === 0) {
			image = makeImage(width, height, () => [0, 0, 0, 255])
		} else if (index % 5 === 1) {
			image = makeImage(width, height, (x, y) => [x * 40, y * 40, (x + y) * 20, 255])
		} else if (index % 5 === 2) {
			image = makeImage(width, height, (x, y) => {
				const v = (x * 50 + y * 30) & 0xff
				return [v, v, v, 255]
			})
		} else if (index % 5 === 3) {
			image = makeImage(width, height, (x) => [x * 60, 20, 30, (x * 90) & 0xff])
		} else {
			image = makeImage(width, height, () => [
				Math.floor(rnd() * 256),
				Math.floor(rnd() * 256),
				Math.floor(rnd() * 256),
				Math.floor(rnd() * 256)
			])
		}
		const source = encodePng(image)
		const result = optimizePng(source)
		if (!result.ok) allOk = false
		if (result.ok && !sameImage(decodePng(result.bytes), image)) allLossless = false
		if (result.ok && result.optimized !== result.after < result.before) sizesOk = false
	}
	ok('20 张图全部优化成功', allOk)
	ok('20 张图全部逐字节无损', allLossless)
	ok('optimized 标记与体积一致', sizesOk)
}

// ============================================================
console.log('\n== 11. 无收益时保留原图 ==')
{
	const image = makeImage(24, 16, (x, y) => [x * 9, y * 15, (x ^ y) * 7, 255])
	const first = optimizePng(encodePng(image))
	ok('第一次优化有效', first.ok === true && first.optimized === true)
	const second = optimizePng(first.bytes)
	ok('第二次成功', second.ok === true)
	eq('第二次不再变小', second.optimized, false)
	eq('第二次策略', second.strategy, 'kept-original')
	ok('第二次字节等于输入', sameBytes(second.bytes, first.bytes))
}

// ============================================================
console.log('\n== 12. 附加块安全位与排序 ==')
{
	const image = makeImage(2, 1, (x) => (x === 0 ? [255, 0, 0] : [0, 0, 255]))
	const png = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		raw: Uint8Array.from([0, 255, 0, 0, 0, 0, 255]),
		before: [
			{ type: 'gAMA', data: Uint8Array.from([0, 0, 0, 1]) },
			{ type: 'sRGB', data: Uint8Array.from([0]) },
			{ type: 'tEXt', data: Uint8Array.from([48, 49, 56, 51, 50]) }, // 裸文本 "01832"
			{ type: 'pHYs', data: new Uint8Array(9) },
			{ type: 'vpAg', data: Uint8Array.from([1, 2, 3]) }, // safe-to-copy
			{ type: 'vpAG', data: Uint8Array.from([4, 5, 6]) } // unsafe
		]
	})
	const result = optimizePng(png)
	ok('附加块用例优化成功', result.ok === true)
	const types = chunkTypes(result.bytes)
	ok('gAMA 保留', types.indexOf('gAMA') !== -1)
	ok('sRGB 保留', types.indexOf('sRGB') !== -1)
	ok('pHYs 保留', types.indexOf('pHYs') !== -1)
	ok('safe 未知块保留', types.indexOf('vpAg') !== -1)
	ok('unsafe 未知块丢弃', types.indexOf('vpAG') === -1)
	const text = findChunk(result.bytes, 'tEXt')
	ok('tEXt 原字节保留', text !== null && sameBytes(text.data, Uint8Array.from([48, 49, 56, 51, 50])))

	// 顺序：gAMA/sRGB 在 PLTE 前（若有），PLTE 在 tRNS 前，IDAT 在最后一块文本前，IEND 最后
	const order = types.indexOf('IDAT')
	ok('gAMA 在 IDAT 之前', types.indexOf('gAMA') < order)
	ok('tEXt 在 IEND 之前', types.indexOf('tEXt') < types.length - 1)
	eq('IEND 是最后一块', types[types.length - 1], 'IEND')
}

// ============================================================
console.log('\n== 13. iCCP 家族策略 / 颜色相关块丢弃 ==')
{
	// 全是灰度的 RGB 输入 -> 输出灰度，iCCP 必须丢弃
	const grayish = buildPng({
		width: 3,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		raw: Uint8Array.from([0, 10, 10, 10, 20, 20, 20, 30, 30, 30]),
		before: [
			{ type: 'iCCP', data: Uint8Array.from([1, 2, 3, 4]) },
			{ type: 'sBIT', data: Uint8Array.from([8, 8, 8]) },
			{ type: 'bKGD', data: Uint8Array.from([0, 0, 0, 0, 0, 0]) }
		]
	})
	const grayResult = optimizePng(grayish, { allowPalette: false })
	ok('灰度化用例成功', grayResult.ok === true)
	eq('输出灰度类型', grayResult.colorType, 0)
	const grayTypes = chunkTypes(grayResult.bytes)
	ok('跨家族 iCCP 被丢弃', grayTypes.indexOf('iCCP') === -1)
	ok('sBIT 被丢弃', grayTypes.indexOf('sBIT') === -1)
	ok('bKGD 被丢弃', grayTypes.indexOf('bKGD') === -1)

	// RGB 输入 -> RGB 输出，iCCP 同家族保留
	const colorful = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		raw: Uint8Array.from([0, 255, 0, 0, 0, 0, 255]),
		before: [{ type: 'iCCP', data: Uint8Array.from([1, 2, 3, 4]) }]
	})
	const colorResult = optimizePng(colorful, { allowPalette: false })
	ok('同家族 iCCP 保留', chunkTypes(colorResult.bytes).indexOf('iCCP') !== -1)
}

// ============================================================
console.log('\n== 14. CRC 与 zlib 包装 ==')
{
	const image = makeImage(10, 6, (x, y) => [x * 20, y * 30, (x + y) * 10, 255])
	const result = optimizePng(encodePng(image))
	ok('CRC 用例成功', result.ok === true)

	let pos = 8
	let crcOk = true
	let sawIend = false
	while (pos + 12 <= result.bytes.length) {
		const size = readU32(result.bytes, pos)
		const stored = readU32(result.bytes, pos + 8 + size)
		const computed = crc32(result.bytes.subarray(pos + 4, pos + 8 + size))
		if (stored !== computed) crcOk = false
		const type = String.fromCharCode(
			result.bytes[pos + 4],
			result.bytes[pos + 5],
			result.bytes[pos + 6],
			result.bytes[pos + 7]
		)
		pos += 12 + size
		if (type === 'IEND') {
			sawIend = true
			break
		}
	}
	ok('所有块 CRC 正确', crcOk)
	ok('读到 IEND', sawIend)

	const idat = findChunk(result.bytes, 'IDAT')
	eq('IDAT 是 zlib 包装（0x78）', idat.data[0], 0x78)
	let inflatedOk = false
	try {
		inflatedOk = inflate(idat.data).length > 0
	} catch (error) {
		inflatedOk = false
	}
	ok('inflate(IDAT) 成功', inflatedOk)
	let rawThrew = false
	try {
		inflateRaw(idat.data)
	} catch (error) {
		rawThrew = true
	}
	ok('inflateRaw(IDAT) 抛错（证明确实带 zlib 头）', rawThrew)
}

// ============================================================
console.log('\n== 15. decodePng 亚字节位深 ==')
{
	// 调色板 1 位 + tRNS：[1,0,1,0,0,1,1,0] -> 0xA6
	const palette = Uint8Array.from([10, 20, 30, 40, 50, 60])
	const palettePng = buildPng({
		width: 8,
		height: 1,
		colorType: 3,
		bitDepth: 1,
		palette,
		transparency: Uint8Array.from([255, 128]),
		raw: Uint8Array.from([0, 0xa6])
	})
	const paletteDecoded = decodePng(palettePng)
	ok('1 位调色板解码成功', paletteDecoded !== null)
	if (paletteDecoded) {
		const expected = [40, 50, 60, 128, 10, 20, 30, 255, 40, 50, 60, 128, 10, 20, 30, 255, 10, 20, 30, 255, 40, 50, 60, 128, 40, 50, 60, 128, 10, 20, 30, 255]
		ok('1 位索引与 tRNS 正确', sameBytes(paletteDecoded.data, Uint8Array.from(expected)))
	}

	// 调色板 2 位 + Sub 过滤（bpp 必须是 1）
	const row0 = Uint8Array.from([0x1b, 0xe4]) // 索引 0,1,2,3 | 3,2,1,0
	const filteredRow0 = Uint8Array.from([row0[0], (row0[1] - row0[0]) & 0xff])
	const subPng = buildPng({
		width: 8,
		height: 1,
		colorType: 3,
		bitDepth: 2,
		palette: Uint8Array.from([0, 0, 0, 85, 0, 0, 170, 0, 0, 255, 255, 255]),
		raw: concat([Uint8Array.from([1]), filteredRow0])
	})
	const subDecoded = decodePng(subPng)
	ok('2 位 + Sub(bpp=1) 解码成功', subDecoded !== null)
	if (subDecoded) {
		const indices = [0, 1, 2, 3, 3, 2, 1, 0]
		let okIndices = true
		for (let x = 0; x < 8; x++) {
			// 四个调色板项分别是 0 / 85 / 170 / 255 灰
			const expectedGray = indices[x] * 85
			if (subDecoded.data[x * 4] !== expectedGray) okIndices = false
		}
		ok('2 位索引正确', okIndices)
	}

	// 调色板 2 位 + Paeth（带上一行）
	const paethRaw = concat([
		Uint8Array.from([0, 0x1b, 0xe4]),
		Uint8Array.from([4, 0x00, 0x37])
	])
	const paethPng = buildPng({
		width: 8,
		height: 2,
		colorType: 3,
		bitDepth: 2,
		palette: Uint8Array.from([0, 0, 0, 85, 0, 0, 170, 0, 0, 255, 255, 255]),
		raw: paethRaw
	})
	const paethDecoded = decodePng(paethPng)
	ok('2 位 + Paeth(bpp=1) 解码成功', paethDecoded !== null)
	if (paethDecoded) {
		const secondRow = [0, 1, 2, 3, 0, 1, 2, 3]
		let okPaeth = true
		for (let x = 0; x < 8; x++) {
			if (paethDecoded.data[(8 + x) * 4] !== secondRow[x] * 85) okPaeth = false
		}
		ok('Paeth 第二行正确', okPaeth)
	}

	// 灰度 1 / 2 / 4 位：放大值必须是 255 / 85 / 17 的倍数
	const gray1 = decodePng(
		buildPng({ width: 8, height: 1, colorType: 0, bitDepth: 1, raw: Uint8Array.from([0, 0xaa]) })
	)
	ok('灰度 1 位解码成功', gray1 !== null)
	if (gray1) {
		eq('灰度 1 位第一像素', gray1.data[0], 255)
		eq('灰度 1 位第二像素', gray1.data[4], 0)
	}

	const gray2 = decodePng(
		buildPng({ width: 4, height: 1, colorType: 0, bitDepth: 2, raw: Uint8Array.from([0, 0x1b]) })
	)
	ok('灰度 2 位解码成功', gray2 !== null)
	if (gray2) {
		eq('灰度 2 位 0', gray2.data[0], 0)
		eq('灰度 2 位 1', gray2.data[4], 85)
		eq('灰度 2 位 2', gray2.data[8], 170)
		eq('灰度 2 位 3', gray2.data[12], 255)
	}

	const gray4 = decodePng(
		buildPng({ width: 2, height: 1, colorType: 0, bitDepth: 4, raw: Uint8Array.from([0, 0x38]) })
	)
	ok('灰度 4 位解码成功', gray4 !== null)
	if (gray4) {
		eq('灰度 4 位样本 3', gray4.data[0], 51)
		eq('灰度 4 位样本 8', gray4.data[4], 136)
	}
}

// ============================================================
console.log('\n== 16. decodePng 的 tRNS 颜色键 ==')
{
	const rgbPng = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		transparency: Uint8Array.from([0, 255, 0, 0, 0, 0]), // 红色键
		raw: Uint8Array.from([0, 255, 0, 0, 0, 255, 0])
	})
	const rgbDecoded = decodePng(rgbPng)
	ok('RGB tRNS 解码成功', rgbDecoded !== null)
	if (rgbDecoded) {
		eq('命中颜色键的像素 alpha', rgbDecoded.data[3], 0)
		eq('命中颜色键的像素 RGB 保留', rgbDecoded.data[0], 255)
		eq('未命中的像素 alpha', rgbDecoded.data[7], 255)
	}

	const grayPng = buildPng({
		width: 2,
		height: 1,
		colorType: 0,
		bitDepth: 8,
		transparency: Uint8Array.from([0, 128]),
		raw: Uint8Array.from([0, 128, 200])
	})
	const grayDecoded = decodePng(grayPng)
	ok('灰度 tRNS 解码成功', grayDecoded !== null)
	if (grayDecoded) {
		eq('灰度键命中 alpha', grayDecoded.data[3], 0)
		eq('灰度键未命中 alpha', grayDecoded.data[7], 255)
	}
}

// ============================================================
console.log('\n== 17. decodePng 仍然拒绝的组合 ==')
{
	const deep = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 16,
		raw: new Uint8Array(13)
	})
	ok('16 位返回 null', decodePng(deep) === null)

	const interlaced = buildPng({
		width: 2,
		height: 1,
		colorType: 2,
		bitDepth: 8,
		interlace: 1,
		raw: Uint8Array.from([0, 1, 2, 3, 4, 5, 6])
	})
	ok('隔行返回 null', decodePng(interlaced) === null)

	const outOfRange = buildPng({
		width: 2,
		height: 1,
		colorType: 3,
		bitDepth: 8,
		palette: Uint8Array.from([10, 20, 30]),
		raw: Uint8Array.from([0, 0, 1])
	})
	ok('调色板索引越界返回 null', decodePng(outOfRange) === null)
}

// ============================================================
console.log('\n== 18. 裸 tEXt 互通（光棱坦克参数） ==')
{
	const image = makeImage(16, 16, (x, y) => [x * 15, y * 15, 128, 255])
	const preset = '01832'
	const source = encodePng(image, preset)
	const result = optimizePng(source)
	ok('带 tEXt 的图优化成功', result.ok === true)
	eq('tEXt 原样读回', readPngText(result.bytes), preset)
}

// ============================================================
console.log('\n== 19. 输出缓冲与输入不变性 ==')
{
	const image = makeImage(30, 20, (x, y) => [x * 8, y * 12, (x * y) & 0xff, 255])
	const source = encodePng(image)
	const snapshot = source.slice()
	const result = optimizePng(source)
	ok('用例优化成功', result.ok === true && result.optimized === true)
	eq('输出 byteOffset 为 0', result.bytes.byteOffset, 0)
	eq('输出 buffer 长度精确', result.bytes.buffer.byteLength, result.bytes.length)
	ok('输入没有被修改', sameBytes(source, snapshot))
}

// ============================================================
console.log('\n== 20. 性能基准 ==')
{
	const image = makeImage(256, 256, (x, y) => [(x * 3) & 0xff, (y * 5) & 0xff, (x + y) & 0xff, 255])
	const source = encodePng(image)
	const started = Date.now()
	const result = optimizePng(source, { mode: 'fast' })
	const elapsed = Date.now() - started
	ok('256x256 优化成功', result.ok === true)
	console.log('  256x256 快速档耗时 ' + elapsed + 'ms，' + result.before + ' -> ' + result.after + ' 字节')
	ok('256x256 耗时在 5 秒内', elapsed < 5000, elapsed + 'ms')
}

// ============================================================
console.log('\n=============================')
console.log('  通过 ' + pass + ' 项，失败 ' + fail + ' 项')
console.log('=============================\n')
process.exit(fail === 0 ? 0 : 1)
