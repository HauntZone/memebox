/**
 * 图片压缩工具的平台层薄壳。
 *
 * 页面只从这里拿能力，不出现任何 uni.* / plus / canvas 代码。
 * 和另外三个 adapter 的区别：这个工具不需要 canvasId —— PNG 和 JPEG 都是
 * 「读原始文件字节 → 纯 JS 编解码」，平台层只负责选图、读文件、落盘和存相册。
 */

import {
	platformName,
	noteError,
	getDiagnostics,
	chooseImages,
	getImageSize,
	readFileBytes,
	readFileBytesStrict,
	savePng as savePngPlatform,
	exportPngBytes as exportPngBytesPlatform,
	exportJpegBytes as exportJpegBytesPlatform,
	releaseImage as releaseImagePlatform
} from './imagePlatform.js'

const FILE_PREFIX = 'compress-' // 只用来认出「哪些文件是我们自己写出来的」

export {
	platformName,
	noteError,
	getDiagnostics,
	chooseImages,
	getImageSize,
	readFileBytes,
	readFileBytesStrict
}

/** 把 pngOptimize.js 算好的 PNG 字节落成文件 */
export function exportPngBytes(bytes) {
	return exportPngBytesPlatform(bytes, FILE_PREFIX)
}

/** 把 jpegOptimize.js 算好的 JPEG 字节落成文件 */
export function exportJpegBytes(bytes) {
	return exportJpegBytesPlatform(bytes, FILE_PREFIX)
}

export function savePng(src, fileName) {
	return savePngPlatform(src, fileName)
}

export function releaseImage(src) {
	return releaseImagePlatform(src, FILE_PREFIX)
}
