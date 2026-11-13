/**
 * jpegOptimize.js + jpegJs.js 的纯逻辑测试。
 *
 * 跑法见 test/README.md：把 common/ 里的 jpegOptimize.js、jpegJs.js 和本文件复制到
 * 一个带 {"type":"module"} 的临时目录，再用 ELECTRON_RUN_AS_NODE=1 执行。
 *
 * 重点：
 * - 编解码往返（会有损，用像素误差阈值而不是逐字节）；
 * - EXIF orientation 的解析与「烘焙进像素」（手机竖拍照片不能躺倒）；
 * - 解码必须走 useTArray（小程序 / 浏览器没有 Node 的 Buffer）。
 */

import { decodeJpeg, encodeJpeg } from './jpegJs.js'
import {
	JPEG_LIMITS,
	isJpeg,
	readJpegSize,
	readJpegOrientation,
	applyOrientation,
	compressJpegBytes
} from './jpegOptimize.js'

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

function makeImage(w, h, fn) {
	const data = new Uint8Array(w * h * 4)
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

function photo(w, h) {
	return makeImage(w, h, (x, y) => {
		const base = Math.sin(x / 17) * 60 + Math.cos(y / 23) * 60 + 128
		return [
			Math.max(0, Math.min(255, base + x * 0.1)),
			Math.max(0, Math.min(255, base + y * 0.1)),
			Math.max(0, Math.min(255, 200 - base / 3)),
			255
		]
	})
}

function sameBytes(a, b) {
	if (!a || !b || a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
	return true
}

function pixelAt(image, x, y) {
	const i = (y * image.width + x) * 4
	return [image.data[i], image.data[i + 1], image.data[i + 2], image.data[i + 3]]
}

function pixelDistance(a, b) {
	return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])
}

/** 在 SOI 之后插入一个带 orientation 的 APP1(EXIF) */
function withExif(jpeg, orientation, littleEndian) {
	const tiff = []
	if (littleEndian !== false) {
		tiff.push(0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00)
		tiff.push(0x01, 0x00) // IFD0 entry count
		tiff.push(0x12, 0x01) // tag 0x0112
		tiff.push(0x03, 0x00) // type SHORT
		tiff.push(0x01, 0x00, 0x00, 0x00) // count 1
		tiff.push(orientation & 0xff, 0x00, 0x00, 0x00) // value
		tiff.push(0x00, 0x00, 0x00, 0x00) // next IFD
	} else {
		tiff.push(0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08)
		tiff.push(0x00, 0x01)
		tiff.push(0x01, 0x12)
		tiff.push(0x00, 0x03)
		tiff.push(0x00, 0x00, 0x00, 0x01)
		tiff.push(0x00, orientation & 0xff, 0x00, 0x00)
		tiff.push(0x00, 0x00, 0x00, 0x00)
	}
	const payload = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00].concat(tiff) // "Exif\0\0" + TIFF
	const length = payload.length + 2
	const app1 = [0xff, 0xe1, (length >> 8) & 0xff, length & 0xff].concat(payload)
	const out = new Uint8Array(2 + app1.length + (jpeg.length - 2))
	out[0] = jpeg[0]
	out[1] = jpeg[1]
	out.set(Uint8Array.from(app1), 2)
	out.set(jpeg.subarray(2), 2 + app1.length)
	return out
}

// ============================================================
console.log('\n== 1. jpeg-js 编解码往返 ==')
{
	const image = makeImage(16, 12, (x, y) => [x * 12, y * 18, 100, 255])
	const encoded = encodeJpeg(image, 90)
	ok('编码结果以 FF D8 开头', encoded.data[0] === 0xff && encoded.data[1] === 0xd8)
	eq('编码结果以 FF D9 结尾', encoded.data[encoded.data.length - 1], 0xd9)
	const decoded = decodeJpeg(encoded.data, { useTArray: true, formatAsRGBA: true })
	eq('解码宽度', decoded.width, 16)
	eq('解码高度', decoded.height, 12)
	eq('解码为 RGBA', decoded.data.length, 16 * 12 * 4)
	let diff = 0
	for (let i = 0; i < image.data.length; i++) diff += Math.abs(image.data[i] - decoded.data[i])
	const mean = diff / image.data.length
	ok('编码质量为 90 时平均误差 < 10', mean < 10, 'mean=' + mean.toFixed(2))
	// Buffer 是 Uint8Array 的子类，用 instanceof 判不出来；要比构造器
	ok('解码结果是 Uint8Array（没有用 Buffer）', decoded.data.constructor === Uint8Array)
	ok('编码结果也是 Uint8Array（没有用 Buffer）', encoded.data.constructor === Uint8Array)
}

// ============================================================
console.log('\n== 2. 格式与尺寸 ==')
{
	const image = photo(37, 21)
	const jpeg = encodeJpeg(image, 85).data
	eq('isJpeg 认得 JPEG', isJpeg(jpeg), true)
	eq('isJpeg 拒绝 PNG', isJpeg(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), false)
	const size = readJpegSize(jpeg)
	ok('SOF 尺寸解析成功', size !== null)
	if (size) {
		eq('宽度', size.width, 37)
		eq('高度', size.height, 21)
	}
	eq('非 JPEG 尺寸返回 null', readJpegSize(Uint8Array.from([1, 2, 3, 4])), null)
}

// ============================================================
console.log('\n== 3. EXIF orientation 解析 ==')
{
	const base = encodeJpeg(makeImage(8, 6, (x, y) => [x * 20, y * 30, 50, 255]), 90).data
	for (let orientation = 1; orientation <= 8; orientation++) {
		eq('小端 orientation ' + orientation, readJpegOrientation(withExif(base, orientation, true)), orientation)
		eq('大端 orientation ' + orientation, readJpegOrientation(withExif(base, orientation, false)), orientation)
	}
	eq('没有 EXIF 时默认 1', readJpegOrientation(base), 1)
	eq('非 JPEG 默认 1', readJpegOrientation(Uint8Array.from([1, 2, 3])), 1)

	// 损坏的 EXIF：TIFF 魔数不对
	const broken = withExif(base, 6, true)
	broken[2 + 4 + 6 + 2] = 0x00 // 破坏 TIFF 头的 42
	eq('损坏 EXIF 退回 1', readJpegOrientation(broken), 1)
}

// ============================================================
console.log('\n== 4. applyOrientation 的 8 种变换 ==')
{
	// 3x2，像素值直接当标签：A=0, B=1, C=2 / D=3, E=4, F=5
	const image = makeImage(3, 2, (x, y) => {
		const index = y * 3 + x
		return [index, index, index, 255]
	})
	function labels(result) {
		const rows = []
		for (let y = 0; y < result.height; y++) {
			const row = []
			for (let x = 0; x < result.width; x++) row.push(pixelAt(result, x, y)[0])
			rows.push(row)
		}
		return JSON.stringify(rows)
	}
	const expected = {
		1: [[0, 1, 2], [3, 4, 5]],
		2: [[2, 1, 0], [5, 4, 3]],
		3: [[5, 4, 3], [2, 1, 0]],
		4: [[3, 4, 5], [0, 1, 2]],
		5: [[0, 3], [1, 4], [2, 5]],
		6: [[3, 0], [4, 1], [5, 2]],
		7: [[5, 2], [4, 1], [3, 0]],
		8: [[2, 5], [1, 4], [0, 3]]
	}
	for (let orientation = 1; orientation <= 8; orientation++) {
		const result = applyOrientation(image, orientation)
		eq('orientation ' + orientation, labels(result), JSON.stringify(expected[orientation]))
	}
	const untouched = applyOrientation(image, 9)
	ok('非法方向原样返回', untouched === image)
}

// ============================================================
console.log('\n== 5. 端到端：EXIF 方向烘焙进像素 ==')
{
	const colors = [
		[255, 0, 0],
		[0, 255, 0],
		[0, 0, 255],
		[255, 255, 0],
		[255, 0, 255],
		[0, 255, 255]
	]
	const image = makeImage(3, 2, (x, y) => colors[y * 3 + x])
	const base = encodeJpeg(image, 95).data
	const rotated = withExif(base, 6, true)
	const result = compressJpegBytes(rotated, { quality: 95 })
	ok('方向 6 的图压缩成功', result.ok === true)
	if (result.ok) {
		eq('识别出的方向', result.orientation, 6)
		eq('输出宽度（宽高交换）', result.width, 2)
		eq('输出高度（宽高交换）', result.height, 3)
		const decoded = decodeJpeg(result.bytes, { useTArray: true, formatAsRGBA: true })
		eq('解码宽度', decoded.width, 2)
		eq('解码高度', decoded.height, 3)
		// 原图 A B C / D E F，方向 6（顺时针 90°）应为 D A / E B / F C
		const expected = [[3, 0], [4, 1], [5, 2]]
		let allNear = true
		for (let y = 0; y < 3; y++) {
			for (let x = 0; x < 2; x++) {
				const actual = pixelAt(decoded, x, y)
				const target = colors[expected[y][x]]
				if (pixelDistance(actual, target) > 90) allNear = false
			}
		}
		ok('旋转后每个位置的颜色对得上', allNear)
	}
}

// ============================================================
console.log('\n== 6. 质量档与输出体积 ==')
{
	const image = photo(96, 72)
	const source = encodeJpeg(image, 95).data
	const low = compressJpegBytes(source, { quality: 30 })
	const high = compressJpegBytes(source, { quality: 90 })
	ok('低质量压缩成功', low.ok === true)
	ok('高质量压缩成功', high.ok === true)
	if (low.ok && high.ok) {
		ok('低质量输出更小', low.bytes.length < high.bytes.length, low.after + ' vs ' + high.after)
		eq('低质量档记录', low.quality, 30)
		eq('高质量档记录', high.quality, 90)
		eq('尺寸保持', low.width, 96)
		eq('高度保持', low.height, 72)
		eq('optimized 与体积一致', low.optimized, low.after < low.before)
		eq('输出缓冲 byteOffset 为 0', low.bytes.byteOffset, 0)
		eq('输出 buffer 长度精确', low.bytes.buffer.byteLength, low.bytes.length)
		ok('输出仍是 JPEG', isJpeg(low.bytes))
	}
	eq('质量 0 夹到 1', compressJpegBytes(source, { quality: 0 }).quality, 1)
	eq('质量 999 夹到 100', compressJpegBytes(source, { quality: 999 }).quality, 100)
	eq('缺省质量 80', compressJpegBytes(source).quality, JPEG_LIMITS.defaultQuality)
}

// ============================================================
console.log('\n== 7. 拒绝路径与输入不变性 ==')
{
	const notJpeg = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])
	const notJpegResult = compressJpegBytes(notJpeg)
	eq('非 JPEG 被拒绝', notJpegResult.ok, false)
	eq('非 JPEG reason', notJpegResult.reason, 'not-jpeg')

	// 构造一个声明 12000x12000（144MP）的 SOF，尺寸判断必须在解码前生效
	const huge = Uint8Array.from([
		0xff, 0xd8,
		0xff, 0xc0, 0x00, 0x11, 0x08, 0x2e, 0xe0, 0x2e, 0xe0, 0x03,
		0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
		0xff, 0xd9
	])
	const hugeResult = compressJpegBytes(huge)
	eq('超大 JPEG 被拒绝', hugeResult.ok, false)
	eq('超大 JPEG reason', hugeResult.reason, 'too-large')
	ok('50MP 在允许范围内', JPEG_LIMITS.maxPixels >= 50000000, JPEG_LIMITS.maxPixels)

	const source = encodeJpeg(photo(24, 18), 90).data
	const snapshot = source.slice()
	const result = compressJpegBytes(source, { quality: 70 })
	ok('正常输入没有被修改', sameBytes(source, snapshot))
	ok('正常输入成功', result.ok === true)
	ok('结果不是原引用', result.bytes !== source)
}

// ============================================================
console.log('\n== 8. 性能基准 ==')
{
	const image = photo(1200, 900)
	const source = encodeJpeg(image, 90).data
	const started = Date.now()
	const result = compressJpegBytes(source, { quality: 80 })
	const elapsed = Date.now() - started
	ok('1200x900 压缩成功', result.ok === true)
	console.log(
		'  1200x900 解码 + 编码耗时 ' + elapsed + 'ms，' +
		(result.ok ? result.before + ' -> ' + result.after + ' 字节' : '失败')
	)
	ok('1200x900 耗时在 5 秒内', elapsed < 5000, elapsed + 'ms')
}

// ============================================================
console.log('\n=============================')
console.log('  通过 ' + pass + ' 项，失败 ' + fail + ' 项')
console.log('=============================\n')
process.exit(fail === 0 ? 0 : 1)
