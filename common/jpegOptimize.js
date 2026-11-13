/**
 * JPEG 纯 JS 有损重编码。没有任何平台依赖。
 *
 * 和 PNG 那个模块不同：JPEG 本身是有损格式，这里做的是「按质量重编码」而不是无损，
 * 所以没有「逐字节校验通过」这回事，卖点是「不依赖各端的 compressImage，三端结果一致」。
 *
 * 两个必须做对的点：
 * 1. **EXIF 方向要烘焙进像素**。重编码会丢掉 EXIF，不处理的话手机竖拍照片会躺倒。
 *    这里在解码后按 EXIF orientation 旋转/翻转，输出一张方向正确、没有 EXIF 的图。
 * 2. **解码用 `useTArray: true`**。jpeg-js 默认走 Node 的 Buffer，小程序 / 浏览器没有它；
 *    打开这个选项后拿到的是 Uint8Array，三端一致。
 *
 * 编解码器：common/jpegJs.js（jpeg-js 0.4.4，MIT / Apache-2.0 / Adobe BSD-3，见 LICENSE）。
 */

import { decodeJpeg, encodeJpeg } from './jpegJs.js'

export const JPEG_LIMITS = {
	// 和 jpeg-js 自己的 maxResolutionInMP 对齐（100MP）。50MP 手机照片能过；
	// 再高就不是「压不压得动」的问题，而是纯 JS 的块缓冲 / RGBA 会把手机内存打爆。
	// 50MP 大约是 200MB RGBA，方向 5~8 还要再一份 200MB 旋转副本。
	maxPixels: 100000000,
	defaultQuality: 80
}

function failure(reason, message) {
	return { ok: false, reason, message }
}

function describe(error) {
	if (!error) return '未知错误'
	return error.message || String(error)
}

function exactBytes(bytes) {
	if (bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.length) return bytes
	const copy = new Uint8Array(bytes.length)
	copy.set(bytes)
	return copy
}

function clampQuality(value) {
	if (typeof value !== 'number' || !isFinite(value)) return JPEG_LIMITS.defaultQuality
	return Math.max(1, Math.min(100, Math.round(value)))
}

export function isJpeg(bytes) {
	return !!bytes && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

/**
 * 扫 JPEG 的 marker，找到 SOF（帧头）里的宽高。不解码像素，
 * 用来在分配几十 MB 之前先做尺寸上限判断。
 */
export function readJpegSize(bytes) {
	if (!isJpeg(bytes)) return null
	let pos = 2
	while (pos + 4 <= bytes.length) {
		if (bytes[pos] !== 0xff) {
			pos++
			continue
		}
		let marker = bytes[pos + 1]
		// 允许 marker 前有多个 0xFF 填充字节
		while (marker === 0xff && pos + 2 < bytes.length) {
			pos++
			marker = bytes[pos + 1]
		}
		if (marker === 0xd9 || marker === 0xda) break // EOI / 图像数据开始
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			pos += 2
			continue
		}
		if (pos + 4 > bytes.length) break
		const length = (bytes[pos + 2] << 8) | bytes[pos + 3]
		if (length < 2 || pos + 2 + length > bytes.length) break
		// SOF0/1/2/3/5/6/7/9/10/11/13/14/15（排除 C4 DHT / C8 JPG / CC DAC）
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			if (pos + 9 > bytes.length) break
			const height = (bytes[pos + 5] << 8) | bytes[pos + 6]
			const width = (bytes[pos + 7] << 8) | bytes[pos + 8]
			return width && height ? { width, height } : null
		}
		pos += 2 + length
	}
	return null
}

/**
 * 从 APP1 的 EXIF 里读 orientation（1~8）。读不到返回 1。
 * EXIF 的 TIFF 头在 `Exif\0\0` 之后，IFD0 里的 tag 0x0112 就是方向。
 */
export function readJpegOrientation(bytes) {
	if (!isJpeg(bytes)) return 1
	let pos = 2
	while (pos + 4 <= bytes.length) {
		if (bytes[pos] !== 0xff) {
			pos++
			continue
		}
		let marker = bytes[pos + 1]
		while (marker === 0xff && pos + 2 < bytes.length) {
			pos++
			marker = bytes[pos + 1]
		}
		if (marker === 0xd9 || marker === 0xda) break
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			pos += 2
			continue
		}
		const length = (bytes[pos + 2] << 8) | bytes[pos + 3]
		if (length < 2 || pos + 2 + length > bytes.length) break
		if (marker === 0xe1) {
			const start = pos + 4
			if (
				length >= 8 &&
				bytes[start] === 0x45 && // E
				bytes[start + 1] === 0x78 && // x
				bytes[start + 2] === 0x69 && // i
				bytes[start + 3] === 0x66 && // f
				bytes[start + 4] === 0x00 &&
				bytes[start + 5] === 0x00
			) {
				const orientation = readTiffOrientation(bytes, start + 6, pos + 2 + length)
				if (orientation) return orientation
			}
		}
		pos += 2 + length
	}
	return 1
}

function readTiffOrientation(bytes, start, end) {
	if (start + 8 > end) return 0
	const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49
	const big = bytes[start] === 0x4d && bytes[start + 1] === 0x4d
	if (!little && !big) return 0
	const u16 = (offset) =>
		little ? bytes[offset] | (bytes[offset + 1] << 8) : (bytes[offset] << 8) | bytes[offset + 1]
	const u32 = (offset) =>
		little
			? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
			: ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
	if (u16(start + 2) !== 42) return 0
	const ifd = start + u32(start + 4)
	if (ifd + 2 > end) return 0
	const count = u16(ifd)
	if (ifd + 2 + count * 12 > end) return 0
	for (let i = 0; i < count; i++) {
		const entry = ifd + 2 + i * 12
		if (u16(entry) !== 0x0112) continue
		if (u16(entry + 2) !== 3 || u32(entry + 4) < 1) return 0 // type 3 = SHORT
		const value = u16(entry + 8)
		return value >= 1 && value <= 8 ? value : 0
	}
	return 0
}

/**
 * 把 EXIF 方向烘焙进像素。输入输出都是 { width, height, data: Uint8Array RGBA }。
 * 5~8 会交换宽高。方向 1 / 非法值原样返回。
 */
export function applyOrientation(image, orientation) {
	if (!image || orientation <= 1 || orientation > 8) return image
	const width = image.width
	const height = image.height
	const data = image.data
	const swapped = orientation >= 5
	const outWidth = swapped ? height : width
	const outHeight = swapped ? width : height
	const out = new Uint8Array(outWidth * outHeight * 4)

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			let nx
			let ny
			if (orientation === 2) {
				nx = width - 1 - x
				ny = y
			} else if (orientation === 3) {
				nx = width - 1 - x
				ny = height - 1 - y
			} else if (orientation === 4) {
				nx = x
				ny = height - 1 - y
			} else if (orientation === 5) {
				nx = y
				ny = x
			} else if (orientation === 6) {
				nx = height - 1 - y
				ny = x
			} else if (orientation === 7) {
				nx = height - 1 - y
				ny = width - 1 - x
			} else {
				// 8
				nx = y
				ny = width - 1 - x
			}
			const source = (y * width + x) * 4
			const target = (ny * outWidth + nx) * 4
			out[target] = data[source]
			out[target + 1] = data[source + 1]
			out[target + 2] = data[source + 2]
			out[target + 3] = data[source + 3]
		}
	}

	return { width: outWidth, height: outHeight, data: out }
}

/**
 * JPEG 字节 -> 按质量重编码的 JPEG 字节。
 * options: { quality: 1~100 }（默认 80）
 *
 * 成功：{ ok:true, bytes, before, after, optimized, width, height, orientation, quality }
 * 失败：{ ok:false, reason, message }
 *
 * `optimized` 只表示输出比输入小；即使更大也返回可保存的输出（用户可能就想换质量档）。
 */
export function compressJpegBytes(bytes, options) {
	const opts = options || {}
	if (!isJpeg(bytes)) return failure('not-jpeg', '不是 JPEG 文件')

	const declared = readJpegSize(bytes)
	if (declared && declared.width * declared.height > JPEG_LIMITS.maxPixels) {
		return failure('too-large', '图片超过 1 亿像素，暂不支持')
	}

	const quality = clampQuality(opts.quality)
	let decoded
	try {
		decoded = decodeJpeg(bytes, {
			useTArray: true,
			formatAsRGBA: true,
			maxResolutionInMP: 100,
			// 50MP 的 DCT 块 + 输出 RGBA + 各分量数据轻松超过 512MB；
			// 太小的上限会让 50MP 在解码阶段直接报 "maxMemoryUsageInMB limit exceeded"。
			maxMemoryUsageInMB: 2048
		})
	} catch (error) {
		return failure('decode-failed', 'JPEG 解码失败：' + describe(error))
	}
	if (!decoded || !decoded.width || !decoded.height || !decoded.data) {
		return failure('decode-failed', 'JPEG 解码失败')
	}
	if (decoded.width * decoded.height > JPEG_LIMITS.maxPixels) {
		return failure('too-large', '图片超过 1 亿像素，暂不支持')
	}

	let image = { width: decoded.width, height: decoded.height, data: decoded.data }
	const orientation = readJpegOrientation(bytes)
	if (orientation !== 1) image = applyOrientation(image, orientation)
	// 方向 5~8 时 applyOrientation 又分配了一份整幅 RGBA；旧的这屏已经没人用了，
	// 尽早断开引用，给后面的编码腾内存（12MP 一份就是 48MB）。
	decoded = null

	let output
	try {
		output = encodeJpeg(image, quality)
	} catch (error) {
		return failure('encode-failed', 'JPEG 编码失败：' + describe(error))
	}
	const encoded = output && output.data
	if (!encoded || !encoded.length) return failure('encode-failed', 'JPEG 编码结果为空')

	const out = exactBytes(encoded)
	return {
		ok: true,
		bytes: out,
		before: bytes.length,
		after: out.length,
		optimized: out.length < bytes.length,
		width: image.width,
		height: image.height,
		orientation,
		quality
	}
}
