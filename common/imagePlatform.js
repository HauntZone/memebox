/**
 * 图片工具的平台适配层：选图、读像素、导出 PNG、保存、回收。
 * 各端差异全部收在这个文件里，common/ 下的纯逻辑内核（phantomTank.js / prismTank.js）
 * 和页面都不碰平台 API。
 *
 * 从 phantomTankAdapter.js 抽出来的，两个坦克共用。与业务有关的两处参数化了：
 * - canvasId：各页面模板里那个隐藏画布的 id
 * - fileNamePrefix：自己写出来的文件名前缀，只用来回收自己产的文件
 *
 * 三处刻意的设计：
 * 1. 分支调度用运行时平台探测（uniPlatform + 能力探测），而不是只靠 #ifdef。
 *    #ifdef 只用来剥离各端专有的全局对象（document / canvas 节点），
 *    这样即使 #ifdef 在某些 HBuilderX 版本里不生效，调度也不会走错分支。
 * 2. 读像素前先 clearRect：drawImage 失败时画布上会残留上一次的数据。
 * 3. releaseImage 只删自己写的文件，且没传前缀时谁都不删（见该函数的注释）。
 */

import { coverRect, resizeCoverImage } from './imageGeometry.js'
import { encodePng } from './pngWriter.js'
import { decodePng } from './pngReader.js'
import { planGlyphCanvas, glyphCellCenter, sliceGlyphCells } from './magicText.js'

// ---------------------------------------------------------------- 平台判定

let cachedPlatform = ''

export function platformName() {
	if (cachedPlatform) return cachedPlatform
	let name = ''
	try {
		const info = uni.getSystemInfoSync()
		if (info && info.uniPlatform) name = info.uniPlatform
	} catch (error) {
		name = ''
	}
	if (!name) {
		// uniPlatform 缺失时按能力探测，顺序不能变：
		// App 的 vue 页面跑在 webview 里，document 是存在的，必须先认出 App。
		if (typeof plus !== 'undefined' && plus) name = 'app'
		else if (typeof wx !== 'undefined' && wx && wx.createSelectorQuery) name = 'mp-weixin'
		else if (typeof document !== 'undefined') name = 'web'
		else name = 'unknown'
	}
	cachedPlatform = name
	return name
}

// ---------------------------------------------------------------- 诊断信息

// 模块级单例，幻影坦克和光棱坦克两个页面共用。同一时刻只有一页在栈顶，
// 所以不会互相覆盖；代价是 canvasNode（已取到/未取到）会沿用上一页的读数，
// 直到本页读一次像素才刷新。
const diag = {
	platform: '',
	canvasNode: '未测试',
	// 本次 readPixels 实际走的路径。canvasNode 在 App 的 canvas 路不会被刷新（沿用旧值），
	// 区分不了「字节路 vs canvas 路」，所以单独记一个，诊断面板据此判断有没有退回 canvas。
	readPath: '未测试',
	readBytes: 0,
	alphaSamples: 0,
	alphaNonZero: 0,
	lastError: ''
}

/** 页面把失败原因记进来，诊断面板里就能看到最近一次错误 */
export function noteError(message) {
	diag.lastError = message || ''
}

export function getDiagnostics() {
	diag.platform = platformName()
	let system = ''
	try {
		const info = uni.getSystemInfoSync()
		system = [info.system, info.platform, info.SDKVersion ? '基础库 ' + info.SDKVersion : '']
			.filter(Boolean)
			.join(' / ')
	} catch (error) {
		system = '(取不到系统信息)'
	}
	return {
		platform: diag.platform,
		system: system,
		canvasNode: diag.canvasNode,
		readPath: diag.readPath,
		readBytes: diag.readBytes,
		alphaSamples: diag.alphaSamples,
		alphaNonZero: diag.alphaNonZero,
		lastError: diag.lastError
	}
}

function noteReadData(data) {
	diag.readBytes = data.length
	let samples = 0
	let nonZero = 0
	// 抽样 alpha 通道：全是 0 基本就说明这一端没读到像素
	for (let i = 3; i < data.length; i += 4 * 997) {
		samples++
		if (data[i] !== 0) nonZero++
	}
	diag.alphaSamples = samples
	diag.alphaNonZero = nonZero
}

// 统一的 cover 绘制（9 参 drawImage 在 H5 / 小程序 / App 都支持裁剪）
function drawCover(ctx, source, sourceWidth, sourceHeight, targetW, targetH) {
	const rect = coverRect(sourceWidth || targetW, sourceHeight || targetH, targetW, targetH)
	ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, targetW, targetH)
}

// ---------------------------------------------------------------- 选图

function makePickError(error) {
	const message = describeError(error)
	const wrapped = new Error(message)
	wrapped.errMsg = message
	return wrapped
}

function isCancel(error) {
	// 「用户取消选择」不是错误，各端都会走到 fail，必须当成空结果处理
	return /cancel/i.test(describeError(error))
}

function pickImagesByApi(pickCount) {
	// 三端统一用 chooseImage。曾经在小程序 / App 上优先用 chooseMedia（直接弹相册页、
	// 不经过 chooseImage 的 nativeUI 动作面板），现在按需求改回 chooseImage ——
	// 好处是三条路径（幻影坦克 / 光棱坦克 / 摸头表情）行为完全一致，出错也更好定位。
	// sourceType 只留 album（去掉了一直有的 camera）：直接进相册页，不再弹「拍照 / 相册」面板。
	//
	// **sizeType 在哪个平台都必须是 original，不能写成 compressed。**
	// 这里曾经是「小程序用 compressed、其它用 original」，理由写的是"反正后面要缩放到长边上限、
	// compressed 还能省内存"。那个理由是错的，而且错得很贵：compressed 会让微信**重新编码成
	// JPEG**，而有损压缩会直接毁掉两种坦克的载体 ——
	//   - 幻影坦克靠 alpha 通道，JPEG 不支持透明，alpha 直接没了；
	//   - 光棱坦克靠一条只有几十级的亮度带，实测**每像素只要 1 级噪声，显形 PSNR 就掉 9.2 dB**
	//     （38.3 → 29.1），8×8 块效应还会在显形时被放大 10.6 倍、变成满屏小方块。
	// 省内存这点收益和它造成的损失完全不成比例。
	return new Promise((resolve, reject) => {
		uni.chooseImage({
			count: pickCount,
			sizeType: ['original'],
			sourceType: ['album'],
			success: (res) => resolve(res.tempFilePaths || []),
			fail: (err) => reject(makePickError(err))
		})
	})
}

/**
 * 选图，返回本地路径数组。
 * - 用户取消时返回空数组，不抛错。
 * - H5 的 uni.chooseImage 只是 input[type=file] 的一层薄封装（失败时只会抛一个
 *   没有任何细节的 "chooseImage:fail"），所以它失败时直接自己建 input 兜底。
 * - 抛出的错误里带上平台名，方便定位是哪一端的问题。
 */
export async function chooseImages(count) {
	const pickCount = count || 1
	try {
		return await pickImagesByApi(pickCount)
	} catch (error) {
		if (isCancel(error)) return []
		if (platformName() === 'web') {
			// #ifdef H5
			try {
				return await pickImagesByDom(pickCount)
			} catch (domError) {
				throw new Error(describeError(domError) + '（web 兜底也失败）')
			}
			// #endif
		}
		throw new Error(describeError(error) + '（' + platformName() + '）')
	}
}

// #ifdef H5
function pickImagesByDom(pickCount) {
	return new Promise((resolve, reject) => {
		try {
			const input = document.createElement('input')
			input.type = 'file'
			input.accept = 'image/*'
			if (pickCount > 1) input.multiple = true
			input.style.cssText =
				'position:absolute;visibility:hidden;z-index:-999;width:0;height:0;top:0;left:0;'
			const cleanup = () => {
				if (input.parentNode) input.parentNode.removeChild(input)
			}
			input.addEventListener('change', () => {
				const files = input.files
				cleanup()
				if (!files || !files.length) {
					resolve([])
					return
				}
				const paths = []
				for (let i = 0; i < files.length && i < pickCount; i++) {
					paths.push(URL.createObjectURL(files[i]))
				}
				resolve(paths)
			})
			input.addEventListener('cancel', () => {
				cleanup()
				resolve([])
			})
			document.body.appendChild(input)
			input.click()
		} catch (error) {
			reject(error)
		}
	})
}
// #endif

export function getImageSize(path) {
	return new Promise((resolve, reject) => {
		uni.getImageInfo({
			src: path,
			success: (res) => resolve({ width: res.width, height: res.height, path: res.path }),
			fail: (err) => reject(new Error('读取图片信息失败：' + describeError(err)))
		})
	})
}

function describeError(err) {
	if (!err) return '未知错误'
	if (typeof err === 'string') return err
	const message = err.errMsg || err.message
	if (message) {
		// App 端的 fail 还会带 code（比如 11 = resultCode is wrong，12 = 无权限），
		// 一起带出来，否则只有一句光秃秃的 "chooseImage:fail"
		return err.code ? message + '（code ' + err.code + '）' : message
	}
	try {
		return JSON.stringify(err)
	} catch (error) {
		return String(err)
	}
}

// ---------------------------------------------------------------- 读像素

// #ifdef H5
let webCanvas = null

function getWebCanvas(width, height) {
	if (!webCanvas) webCanvas = document.createElement('canvas')
	webCanvas.width = width
	webCanvas.height = height
	return webCanvas
}

function readPixelsWeb(path, target, source) {
	return new Promise((resolve, reject) => {
		const image = new Image()
		image.onload = () => {
			try {
				const canvas = getWebCanvas(target.width, target.height)
				const ctx = canvas.getContext('2d')
				ctx.clearRect(0, 0, target.width, target.height)
				drawCover(
					ctx,
					image,
					(source && source.width) || image.naturalWidth || image.width,
					(source && source.height) || image.naturalHeight || image.height,
					target.width,
					target.height
				)
				const imageData = ctx.getImageData(0, 0, target.width, target.height)
				noteReadData(imageData.data)
				resolve({ width: target.width, height: target.height, data: imageData.data })
			} catch (error) {
				reject(new Error('读取像素失败：' + describeError(error)))
			}
		}
		image.onerror = () => reject(new Error('图片加载失败：' + path))
		image.src = path
	})
}
// #endif

// #ifdef MP-WEIXIN
function readPixelsWeixin(path, target, source, instance, canvasId) {
	return getCanvasNode(instance, canvasId).then(
		(canvas) =>
			new Promise((resolve, reject) => {
				canvas.width = target.width
				canvas.height = target.height
				const ctx = canvas.getContext('2d')
				ctx.clearRect(0, 0, target.width, target.height)
				const image = canvas.createImage()
				image.onload = () => {
					try {
						drawCover(
							ctx,
							image,
							(source && source.width) || image.width,
							(source && source.height) || image.height,
							target.width,
							target.height
						)
						const imageData = ctx.getImageData(0, 0, target.width, target.height)
						noteReadData(imageData.data)
						resolve({ width: target.width, height: target.height, data: imageData.data })
					} catch (error) {
						reject(new Error('读取像素失败：' + describeError(error)))
					}
				}
				image.onerror = () => reject(new Error('图片加载失败：' + path))
				image.src = path
			})
	)
}

function getCanvasNode(instance, canvasId) {
	return new Promise((resolve, reject) => {
		uni.createSelectorQuery()
			.in(instance)
			.select('#' + canvasId)
			.fields({ node: true, size: true }, (res) => {
				if (res && res.node) {
					diag.canvasNode = '已取到'
					resolve(res.node)
				} else {
					diag.canvasNode = '未取到'
					reject(new Error('没取到 canvas 节点，检查画布是否被 display:none 或 v-if 隐藏了'))
				}
			})
			.exec()
	})
}
// #endif

// #ifdef APP-PLUS
function readPixelsApp(path, target, source, canvasId) {
	return new Promise((resolve, reject) => {
		const ctx = uni.createCanvasContext(canvasId)
		// 必须先清空：如果 drawImage 失败（比如路径不对、文件还没写完），
		// 画布上会残留上一次 putImageData 的内容，读出来就是上一次的数据 ——
		// 实测中就靠这个误报过「导出保住了透明通道」。清空后失败会得到全 0，能被识别出来。
		ctx.clearRect(0, 0, target.width, target.height)
		drawCover(
			ctx,
			path,
			(source && source.width) || target.width,
			(source && source.height) || target.height,
			target.width,
			target.height
		)
		// 旧版 canvas 的绘制是异步的，必须等 draw 的回调再读像素
		ctx.draw(false, () => {
			uni.canvasGetImageData({
				canvasId: canvasId,
				x: 0,
				y: 0,
				width: target.width,
				height: target.height,
				success: (res) => {
					const data = res.data instanceof Uint8ClampedArray ? res.data : new Uint8ClampedArray(res.data)
					noteReadData(data)
					resolve({ width: target.width, height: target.height, data: data })
				},
				fail: (err) => reject(new Error('读取像素失败：' + describeError(err)))
			})
		})
	})
}
// #endif

// ---------------------------------------------------------------- 字形光栅化
//
// 项目里不能 vendor 字体文件（中文字体几 MB 起、是二进制），所以中文文字只能借平台的
// 文字渲染能力画到 canvas 上再读回像素。**但 canvas 只被关在这一步**：把「一个字 →
// 一张小 RGBA 贴图」光栅化一次，之后排版、沿环旋转、辉光、合成、逐帧全是纯逻辑。
//
// 两个刻意的选择：
// 1. **方格子，不用 measureText**。所有字都画在 cellSize × cellSize 的方格里居中，
//    于是不需要量文字宽度 —— 少一个各端行为不一致的 API，而且中文本来就是方的。
// 2. **画成白色蒙版**，颜色在贴图时用 tint 上（见 magicShape.stampImage）。
//    否则换个配色就得重新光栅化一遍。
//
// 网格怎么排、格子怎么切、墨迹怎么收紧都是纯计算，放在 magicText.js 里（那边可测）；
// 这里只留「把字画到画布上」这一步。

// #ifdef H5
function rasterizeGlyphsWeb(plan) {
	return new Promise((resolve, reject) => {
		try {
			const canvas = document.createElement('canvas')
			canvas.width = plan.width
			canvas.height = plan.height
			const ctx = canvas.getContext('2d')
			ctx.clearRect(0, 0, plan.width, plan.height)
			ctx.fillStyle = '#FFFFFF'
			ctx.font = 'bold ' + Math.round(plan.cellSize * 0.86) + 'px sans-serif'
			ctx.textAlign = 'center'
			ctx.textBaseline = 'middle'
			for (let i = 0; i < plan.chars.length; i++) {
				const at = glyphCellCenter(plan, i)
				ctx.fillText(plan.chars[i], at.x, at.y)
			}
			const imageData = ctx.getImageData(0, 0, plan.width, plan.height)
			resolve(sliceGlyphCells(imageData.data, plan))
		} catch (error) {
			reject(new Error('光栅化字形失败：' + describeError(error)))
		}
	})
}
// #endif

// #ifdef MP-WEIXIN
function rasterizeGlyphsWeixin(plan, instance, canvasId) {
	return getCanvasNode(instance, canvasId).then(
		(canvas) =>
			new Promise((resolve, reject) => {
				try {
					canvas.width = plan.width
					canvas.height = plan.height
					const ctx = canvas.getContext('2d')
					ctx.clearRect(0, 0, plan.width, plan.height)
					ctx.fillStyle = '#FFFFFF'
					ctx.font = 'bold ' + Math.round(plan.cellSize * 0.86) + 'px sans-serif'
					ctx.textAlign = 'center'
					ctx.textBaseline = 'middle'
					for (let i = 0; i < plan.chars.length; i++) {
						const at = glyphCellCenter(plan, i)
						ctx.fillText(plan.chars[i], at.x, at.y)
					}
					const imageData = ctx.getImageData(0, 0, plan.width, plan.height)
					resolve(sliceGlyphCells(imageData.data, plan))
				} catch (error) {
					reject(new Error('光栅化字形失败：' + describeError(error)))
				}
			})
	)
}
// #endif

// #ifdef APP-PLUS
function rasterizeGlyphsApp(plan, canvasId) {
	return new Promise((resolve, reject) => {
		// 旧版 CanvasContext 是 setter 风格，没有 ctx.font —— 必须用 setFontSize 那一套
		// （uqrcode.js 里的 polyfill 就是这个原因，这里照同一套写）。
		const ctx = uni.createCanvasContext(canvasId)
		ctx.clearRect(0, 0, plan.width, plan.height)
		ctx.setFillStyle('#FFFFFF')
		ctx.setFontSize(Math.round(plan.cellSize * 0.86))
		ctx.setTextAlign('center')
		ctx.setTextBaseline('middle')

		for (let i = 0; i < plan.chars.length; i++) {
			const at = glyphCellCenter(plan, i)
			ctx.fillText(plan.chars[i], at.x, at.y)
		}

		ctx.draw(false, () => {
			uni.canvasGetImageData({
				canvasId: canvasId,
				x: 0,
				y: 0,
				width: plan.width,
				height: plan.height,
				success: (res) => {
					const data = res.data instanceof Uint8ClampedArray ? res.data : new Uint8ClampedArray(res.data)
					resolve(sliceGlyphCells(data, plan))
				},
				fail: (err) => reject(new Error('光栅化字形失败：' + describeError(err)))
			})
		})
	})
}
// #endif

/**
 * 把文本里非 ASCII 的字符光栅化成字形贴图：`{ 字: {width, height, data} }`。
 *
 * 调用方要**先按 planGlyphCanvas 的尺寸 prepareCanvas**（App 端旧版 canvas 的像素尺寸
 * 跟着 CSS 走，两边必须是同一个尺寸，否则读到的是错像素）。
 *
 * 返回的是**白色蒙版**，颜色在贴图时上。一次把整串字画在一张画布上只读一次 ——
 * 20 个字读 20 次 getImageData 是没必要的。
 */
export function rasterizeGlyphs({ chars, cellSize, instance, canvasId }) {
	const plan = planGlyphCanvas(chars || '', cellSize)
	if (!plan.chars.length) return Promise.resolve({})

	const platform = platformName()
	if (platform === 'web') return rasterizeGlyphsWeb(plan)
	if (platform === 'mp-weixin') return rasterizeGlyphsWeixin(plan, instance, canvasId)
	if (platform === 'app') return rasterizeGlyphsApp(plan, canvasId)
	return Promise.reject(new Error('当前平台还不支持光栅化字形：' + platform))
}

/**
 * 从文件字节直接解 PNG，绕开各端的 canvas。
 *
 * **这条路是首选**，因为像素是逐字节精确的、各端完全一致。canvas 那条路在安卓上读出来的
 * 像素和文件本身对不上：同一张图网页端显形正常、安卓不正常，而且「从文件字节里读出来的
 * 显形参数」和「canvas 读出来的像素」互相矛盾 —— 文件字节是原样的，所以是 canvas 读错了。
 *
 * 不是 PNG（比如直接选了一张 JPEG 照片）或者解不了，就返回 null 让调用方退回 canvas。
 * 任何异常都吞掉，绝不因为它让读像素整个失败。
 */
async function readPixelsExact(path, target) {
	try {
		const bytes = await readFileBytes(path)
		if (!bytes) return null
		const decoded = decodePng(bytes)
		if (!decoded) return null
		// 尺寸本来就一致就直接用：resizeCoverImage 的同尺寸分支会 slice 出一份完整拷贝，
		// 24MP 上那是 60MB 的纯浪费。decoded 是这里刚解出来的、外部没人持有，直接返回安全。
		// 光棱坦克的显形侧永远按源图尺寸读，走的就是这条短路。
		const resized = decoded.width === target.width && decoded.height === target.height
			? decoded
			: resizeCoverImage(decoded, target.width, target.height)
		if (!resized) return null
		diag.canvasNode = '未使用（直接从文件字节解 PNG）'
		diag.readPath = '字节（纯 JS 解 PNG）'
		noteReadData(resized.data)
		return resized
	} catch (error) {
		return null
	}
}

/**
 * 读取一张图的 RGBA 像素，并等比 cover 到 target 尺寸。
 * target: { width, height }；source: { width, height }（用于裁剪，可缺省）
 * canvasId: 页面模板里那个隐藏画布的 id（H5 用游离 canvas，不需要）
 */
export async function readPixels(path, target, source, instance, canvasId) {
	// 先试从文件字节纯 JS 解 PNG
	const exact = await readPixelsExact(path, target)
	if (exact) return exact

	const platform = platformName()
	// 字节路没走通才落到这里。把实际走的 canvas 路记进诊断 —— 这条路在安卓上读出的像素
	// 可能和文件不一致（记录过的故障），光棱坦克显形异常时它是头号嫌疑，必须能被看见。
	// #ifdef H5
	if (platform === 'web') {
		diag.readPath = 'canvas（H5）'
		return readPixelsWeb(path, target, source)
	}
	// #endif
	// #ifdef MP-WEIXIN
	if (platform === 'mp-weixin') {
		diag.readPath = 'canvas（小程序）'
		return readPixelsWeixin(path, target, source, instance, canvasId)
	}
	// #endif
	// #ifdef APP-PLUS
	if (platform === 'app') {
		diag.readPath = 'canvas（App）'
		return readPixelsApp(path, target, source, canvasId)
	}
	// #endif
	return Promise.reject(new Error('当前平台还不支持读取像素：' + platform))
}

// ---------------------------------------------------------------- 读文件字节

// #ifdef H5
function readFileBytesWeb(path) {
	// chooseImage 在 H5 上给的是 blob URL，fetch 直接能读
	return fetch(path)
		.then((response) => response.arrayBuffer())
		.then((buffer) => new Uint8Array(buffer))
}
// #endif

// #ifdef MP-WEIXIN
function readFileBytesWeixin(path) {
	return new Promise((resolve, reject) => {
		const fs = uni.getFileSystemManager()
		if (!fs || !fs.readFile) {
			reject(new Error('getFileSystemManager 不可用'))
			return
		}
		fs.readFile({
			filePath: path,
			success: (res) => resolve(new Uint8Array(res.data)),
			fail: (error) => reject(new Error('读文件失败：' + describeError(error)))
		})
	})
}
// #endif

/**
 * 把平台给的临时文件复制进应用目录。安卓 10+ 选「原图」时，chooseImage 可能返回
 * content:// 或公共目录路径，plus.io / compressImage 都可能读不了；saveFile 会走
 * 平台自己的复制通道，落到应用可读的目录里。返回副本路径，用完要删。
 */
function saveTempFile(path) {
	return new Promise((resolve, reject) => {
		if (typeof uni === 'undefined' || typeof uni.saveFile !== 'function') {
			reject(new Error('saveFile 不可用'))
			return
		}
		uni.saveFile({
			tempFilePath: path,
			success: (res) => {
				const saved = res && res.savedFilePath
				if (!saved) {
					reject(new Error('saveFile 没有返回路径'))
					return
				}
				resolve(saved)
			},
			fail: (error) => reject(new Error('saveFile 失败：' + describeError(error)))
		})
	})
}

function removeSavedTempFile(path) {
	if (!path) return
	try {
		if (typeof uni !== 'undefined' && typeof uni.removeSavedFile === 'function') {
			uni.removeSavedFile({ filePath: path, success: () => {}, fail: () => {} })
		}
	} catch (error) {
		// 删不掉就算了
	}
	// #ifdef APP-PLUS
	try {
		plus.io.resolveLocalFileSystemURL(
			path,
			(entry) => {
				if (entry && entry.remove) entry.remove(() => {}, () => {})
			},
			() => {}
		)
	} catch (error) {}
	// #endif
}

// #ifdef APP-PLUS
function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 安卓 chooseImage 返回的路径不一定是 plus.io 能直接解析的形式：
 * - 有的 ROM 给裸绝对路径 /storage/...，而 resolveLocalFileSystemURL 要求带 file://；
 * - 有的给 content:// URI（Android 10+ 分区存储 / 系统相册选择器）。
 * 这里把所有可能的写法都列出来逐个试，尽量不依赖某一种 ROM 行为。
 */
function appReadCandidates(path) {
	const list = []
	const push = (value) => {
		if (!value) return
		if (list.indexOf(value) === -1) list.push(value)
	}

	push(path)
	if (path.indexOf('file://') === 0) {
		push(path.slice(7))
	} else if (path.charAt(0) === '/') {
		push('file://' + path)
	}
	try {
		const decoded = decodeURIComponent(path)
		push(decoded)
		if (decoded.charAt(0) === '/' && decoded.indexOf('file://') !== 0) push('file://' + decoded)
	} catch (error) {
		// 不是合法转义，原样就够了
	}
	try {
		push(plus.io.convertLocalFileSystemURL(path))
	} catch (error) {}
	try {
		if (path.indexOf('content://') === 0 && plus.android && typeof plus.android.resolveNativeUri === 'function') {
			const nativePath = plus.android.resolveNativeUri(path)
			push(nativePath)
			if (nativePath && nativePath.charAt(0) === '/') push('file://' + nativePath)
		}
	} catch (error) {}
	return list
}

function readWithFileSystem(path) {
	if (typeof uni === 'undefined' || typeof uni.getFileSystemManager !== 'function') {
		return Promise.reject(new Error('getFileSystemManager 不可用'))
	}
	const fs = uni.getFileSystemManager()
	if (!fs || typeof fs.readFile !== 'function') return Promise.reject(new Error('readFile 不可用'))
	return new Promise((resolve, reject) => {
		fs.readFile({
			filePath: path,
			success: (res) => {
				const data = res && res.data
				if (!data) {
					reject(new Error('readFile 返回空：' + path))
					return
				}
				resolve(new Uint8Array(data))
			},
			fail: (error) => reject(new Error('readFile 失败：' + path + '（' + describeError(error) + '）'))
		})
	})
}

function readWithPlus(path) {
	return new Promise((resolve, reject) => {
		plus.io.resolveLocalFileSystemURL(
			path,
			(entry) => {
				entry.file(
					(file) => {
						const reader = new plus.io.FileReader()
						reader.onloadend = (event) => {
							// readAsDataURL 给的是 data:image/png;base64,xxxx，要的是逗号之后那截
							const result = String((event.target && event.target.result) || '')
							const comma = result.indexOf(',')
							if (comma === -1) {
								reject(new Error('读文件返回的格式不对：' + path))
								return
							}
							resolve(new Uint8Array(uni.base64ToArrayBuffer(result.slice(comma + 1))))
						}
						reader.onerror = () => reject(new Error('读文件失败：' + path))
						reader.readAsDataURL(file)
					},
					() => reject(new Error('取文件失败：' + path))
				)
			},
			(error) =>
				reject(
					new Error(
						'打开文件失败：' + path + (error && error.code ? '（code ' + error.code + '）' : '')
					)
				)
		)
	})
}

async function tryReadApp(path) {
	const candidates = appReadCandidates(path)
	let lastError = null
	for (let i = 0; i < candidates.length; i++) {
		const candidate = candidates[i]
		try {
			const bytes = await readWithFileSystem(candidate)
			if (bytes && bytes.length) return bytes
		} catch (error) {
			if (!lastError) lastError = error
		}
		try {
			const bytes = await readWithPlus(candidate)
			if (bytes && bytes.length) return bytes
		} catch (error) {
			lastError = error
		}
	}
	throw lastError || new Error('打开文件失败：' + path)
}

/** 让平台把图加载一遍，有些端会顺手给出一个可读的本地路径 */
function normalizeImagePathApp(path) {
	return new Promise((resolve) => {
		if (typeof uni === 'undefined' || typeof uni.getImageInfo !== 'function') {
			resolve('')
			return
		}
		uni.getImageInfo({
			src: path,
			success: (res) => resolve((res && res.path) || ''),
			fail: () => resolve('')
		})
	})
}

/** 最后兜底：平台把选中的文件复制进应用目录，再从副本读 */
async function trySaveFileApp(path) {
	const saved = await saveTempFile(path)
	try {
		return await tryReadApp(saved)
	} finally {
		removeSavedTempFile(saved)
	}
}

async function readFileBytesApp(path) {
	if (typeof plus === 'undefined' || !plus.io) throw new Error('plus 运行时不可用')

	let lastError = null
	try {
		return await tryReadApp(path)
	} catch (error) {
		lastError = error
	}

	// 有报告称 App 首次启动时 resolveLocalFileSystemURL 不回调；稍后重试一次
	await delay(120)
	try {
		return await tryReadApp(path)
	} catch (error) {
		lastError = error
	}

	// 平台图像加载器可能给出一个可读的本地路径
	try {
		const normalized = await normalizeImagePathApp(path)
		if (normalized && normalized !== path) return await tryReadApp(normalized)
	} catch (error) {
		lastError = error
	}

	// 最后让平台把文件复制进应用目录再读（安卓 10+ 选原图时 content:// / 公共目录
	// 路径被分区存储挡住，这是已知有效的绕法）
	try {
		return await trySaveFileApp(path)
	} catch (saveError) {
		throw new Error(
			'读取文件失败：' + path +
			(saveError && saveError.message ? '；' + saveError.message : '') +
			(lastError && lastError.message ? '；plus.io：' + lastError.message : '')
		)
	}
}
// #endif

/**
 * 读一个本地文件的原始字节，用来找 PNG 里的 tEXt 块（光棱坦克的显形参数）。
 *
 * **任何失败都 resolve(null)，不抛错。** 元数据只是锦上添花：读不到就退回默认参数，
 * 绝不能因为它让显形本身失败。各端读文件的 API 差异很大，这条兜底是必须的。
 */
export async function readFileBytes(path) {
	if (!path) return null
	try {
		const platform = platformName()
		// #ifdef H5
		if (platform === 'web') return await readFileBytesWeb(path)
		// #endif
		// #ifdef MP-WEIXIN
		if (platform === 'mp-weixin') return await readFileBytesWeixin(path)
		// #endif
		// #ifdef APP-PLUS
		if (platform === 'app') return await readFileBytesApp(path)
		// #endif
		return null
	} catch (error) {
		return null
	}
}

/**
 * readFileBytes 的「失败要抛错」版本，给图片压缩用 —— 它没有 canvas 兜底，
 * 读不到原始字节就没法做无损重编码，必须把真实原因（路径、code）露出来给用户看。
 * 其他工具继续用 readFileBytes 的 null 契约（元数据读不到不该让主流程失败）。
 */
export async function readFileBytesStrict(path) {
	if (!path) throw new Error('缺少文件路径')
	const platform = platformName()
	// #ifdef APP-PLUS
	if (platform === 'app') return await readFileBytesApp(path)
	// #endif
	const bytes = await readFileBytes(path)
	if (!bytes || !bytes.length) throw new Error('读取文件失败：' + path + '（' + platform + '）')
	return bytes
}

// ---------------------------------------------------------------- 导出文件（PNG / GIF）

// 导出的统一流程：先用纯 JS 把字节算出来，再交给各端落成文件。
// 三个端拿到的是同一份字节，不依赖各端 canvas 的导出实现。
// 幻影坦克 / 光棱坦克走 exportPng，摸头表情走 exportGif；落盘路径是同一条。

let fileNameSeed = 0

function nextFileName(fileNamePrefix, ext) {
	fileNameSeed++
	return (fileNamePrefix || 'image-') + Date.now() + '-' + fileNameSeed + '.' + (ext || 'png')
}

// #ifdef H5
function exportBytesWeb(bytes, mime) {
	return new Promise((resolve, reject) => {
		try {
			const blob = new Blob([bytes], { type: mime || 'image/png' })
			resolve({ src: URL.createObjectURL(blob) })
		} catch (error) {
			reject(new Error('生成图片失败：' + describeError(error)))
		}
	})
}
// #endif

/**
 * 回收一批图片资源。
 * - H5 上 exportPng 返回的是 blob URL，换新一批之前要显式回收，
 *   否则每次生成都会漏掉几个几 MB 的对象。
 * - 自己写出来的文件是持久化的（不像 canvas 导出会落到临时目录），必须删掉：
 *   App 会一直占空间，小程序 USER_DATA_PATH 只有 10MB 配额，几次就满了。
 *
 * fileNamePrefix 必须传，否则只回收 blob URL、一个文件都不删 ——
 * 宁可漏删自己产的文件，也不能误删用户选的图。
 */
export function releaseImage(src, fileNamePrefix) {
	if (!src) return
	// #ifdef H5
	if (src.indexOf('blob:') === 0) URL.revokeObjectURL(src)
	// #endif
	if (!fileNamePrefix) return
	// #ifdef APP-PLUS
	if (src.indexOf('_doc/' + fileNamePrefix) === 0 && typeof plus !== 'undefined' && plus.io) {
		plus.io.resolveLocalFileSystemURL(
			src,
			(entry) => {
				if (entry && entry.remove) entry.remove(() => {}, () => {})
			},
			() => {}
		)
	}
	// #endif
	// #ifdef MP-WEIXIN
	if (src.indexOf(fileNamePrefix) !== -1) {
		const fs = uni.getFileSystemManager()
		if (fs && fs.unlink) fs.unlink({ filePath: src, success: () => {}, fail: () => {} })
	}
	// #endif
}

// #ifdef MP-WEIXIN
function exportBytesWeixin(bytes, fileNamePrefix, ext) {
	return new Promise((resolve, reject) => {
		const fs = uni.getFileSystemManager()
		if (!fs) {
			reject(new Error('getFileSystemManager 不可用，无法写文件'))
			return
		}
		const filePath = wx.env.USER_DATA_PATH + '/' + nextFileName(fileNamePrefix, ext)
		fs.writeFile({
			filePath: filePath,
			data: bytes.buffer,
			success: () => resolve({ src: filePath, tempFilePath: filePath }),
			fail: (error) => reject(new Error('写文件失败：' + describeError(error)))
		})
	})
}
// #endif

// #ifdef APP-PLUS
function exportBytesApp(bytes, fileNamePrefix, ext) {
	return new Promise((resolve, reject) => {
		if (typeof plus === 'undefined' || !plus.io) {
			reject(new Error('plus 运行时不可用，无法写文件'))
			return
		}
		const fileName = nextFileName(fileNamePrefix, ext)
		// plus.io 的 writeAsBinary 要的是「纯 base64 字符串」（不能带 data: 前缀，
		// 否则报「写入数据非base64字符串」）。转码用 uni 自带的，别自己实现。
		// 另外社区反馈一次写大文件容易崩，所以按 384KB 分片顺序写 ——
		// FileWriter 每次写完会自动把写入位置后移，顺序调用即追加。
		// 分片长度取 3 的倍数，保证每片 base64 解码后字节数正好。
		const CHUNK = 384 * 1024
		const parts = []
		for (let offset = 0; offset < bytes.length; offset += CHUNK) {
			const end = Math.min(offset + CHUNK, bytes.length)
			const slice = bytes.subarray(offset, end)
			parts.push(uni.arrayBufferToBase64(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.length)))
		}
		plus.io.resolveLocalFileSystemURL(
			'_doc/',
			(entry) => {
				entry.getFile(
					fileName,
					{ create: true },
					(fileEntry) => {
						fileEntry.createWriter(
							(writer) => {
								let index = 0
								writer.onerror = (error) => reject(new Error('写文件失败：' + describeError(error)))
								writer.onwrite = () => {
									index++
									if (index < parts.length) {
										writer.writeAsBinary(parts[index])
									} else {
										resolve({ src: '_doc/' + fileName })
									}
								}
								writer.writeAsBinary(parts[0])
							},
							() => reject(new Error('创建写入器失败'))
						)
					},
					(error) => reject(new Error('创建文件失败：' + describeError(error)))
				)
			},
			(error) => reject(new Error('打开 _doc 目录失败：' + describeError(error)))
		)
	})
}
// #endif

/**
 * 把一批字节落成文件，返回可直接给 <image> 用的 src。
 * 扩展名和 MIME 都要传进来 —— 摸头表情要写 .gif（见 exportGif），
 * 只认 .png 的话它就只能产出坏文件。
 */
function exportBytes(bytes, fileNamePrefix, ext, mime) {
	const platform = platformName()
	// #ifdef H5
	if (platform === 'web') return exportBytesWeb(bytes, mime)
	// #endif
	// #ifdef MP-WEIXIN
	if (platform === 'mp-weixin') return exportBytesWeixin(bytes, fileNamePrefix, ext)
	// #endif
	// #ifdef APP-PLUS
	if (platform === 'app') return exportBytesApp(bytes, fileNamePrefix, ext)
	// #endif
	return Promise.reject(new Error('当前平台还不支持导出文件：' + platform))
}

/**
 * 把 RGBA 像素导出成 PNG，返回可直接给 <image> 用的 src。
 * 字节由 common/pngWriter.js 生成，不经过各端的 canvas 导出实现。
 * fileNamePrefix 决定写出来的文件名，之后要靠它把文件回收掉（见 releaseImage）。
 * pngText 可选：写进 PNG 的 tEXt 块（光棱坦克用它携带显形参数）。
 */
export function exportPng(image, fileNamePrefix, pngText) {
	let bytes
	try {
		bytes = encodePng(image, pngText)
	} catch (error) {
		return Promise.reject(new Error('生成 PNG 数据失败：' + describeError(error)))
	}
	return exportBytes(bytes, fileNamePrefix, 'png', 'image/png')
}

/**
 * 把现成的 GIF 字节落成文件（摸头表情用）。字节由 common/gifWriter.js 生成。
 * 和 exportPng 走同一条落盘路径，区别只有扩展名和 MIME。
 */
export function exportGif(bytes, fileNamePrefix) {
	if (!bytes || !bytes.length) return Promise.reject(new Error('GIF 数据为空'))
	return exportBytes(bytes, fileNamePrefix, 'gif', 'image/gif')
}

/**
 * 把现成的 PNG 字节落成文件（图片压缩用）。字节由 common/pngOptimize.js 生成 ——
 * 已经编码好了，不能再过一遍 encodePng，否则前面的压缩白做。
 */
export function exportPngBytes(bytes, fileNamePrefix) {
	if (!bytes || !bytes.length) return Promise.reject(new Error('PNG 数据为空'))
	return exportBytes(bytes, fileNamePrefix, 'png', 'image/png')
}

/**
 * 把现成的 JPEG 字节落成文件（图片压缩用）。字节由 common/jpegOptimize.js 生成。
 */
export function exportJpegBytes(bytes, fileNamePrefix) {
	if (!bytes || !bytes.length) return Promise.reject(new Error('JPEG 数据为空'))
	return exportBytes(bytes, fileNamePrefix, 'jpg', 'image/jpeg')
}

// ---------------------------------------------------------------- 保存

// #ifdef H5
function savePngWeb(src, fileName) {
	return new Promise((resolve, reject) => {
		try {
			const link = document.createElement('a')
			link.href = src
			link.download = fileName || 'image.png'
			document.body.appendChild(link)
			link.click()
			document.body.removeChild(link)
			resolve()
		} catch (error) {
			reject(new Error('下载失败：' + describeError(error)))
		}
	})
}
// #endif

/**
 * H5 没有相册接口，改为触发下载；小程序 / App 存相册。
 * 名字里带 Png 是历史原因 —— 它只吃 filePath，对 GIF 一样通用（摸头表情就是用它存 GIF 的）。
 */
export function savePng(src, fileName) {
	if (platformName() === 'web') {
		// #ifdef H5
		return savePngWeb(src, fileName)
		// #endif
	}
	return new Promise((resolve, reject) => {
		uni.saveImageToPhotosAlbum({
			filePath: src,
			success: () => resolve(),
			fail: (err) => reject(new Error('保存到相册失败（需要相册权限）：' + describeError(err)))
		})
	})
}

/** savePng 的别名，纯粹为了让「存 GIF」在调用处读起来不别扭。 */
export const saveGif = savePng
