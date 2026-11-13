<template>
	<view class="page">
		<!-- ==================== 选图 ==================== -->
		<view class="card">
			<text class="label">原图</text>
			<text class="hint">PNG 做无损重编码（像素逐字节不变）；JPEG / JPG 按质量有损重编码</text>
			<view class="slot slot-wide" hover-class="slot-hover" @click="pickImage">
				<image v-if="sourceSrc" class="slot-image" :src="sourceSrc" mode="aspectFit"></image>
				<text v-else class="slot-plus">+</text>
			</view>
			<text v-if="sourceInfo" class="hint">{{ sourceInfo }}</text>
			<text v-if="format === 'jpeg' && sourcePixels > 12000000" class="hint">图片超过 1200 万像素，纯 JS 解码 + 编码可能需要几十秒并占用大量内存，请耐心等待。</text>
			<text v-if="format === 'png' && !canCompress" class="hint">动图 PNG 或 16 位 PNG 暂不支持压缩。</text>
		</view>

		<!-- ==================== 参数 ==================== -->
		<view v-if="format === 'png' || format === 'jpeg'" class="card">
			<text class="label">压缩参数</text>
			<template v-if="format === 'png'">
				<view class="row switch-row">
					<text class="label">最佳压缩（更慢）</text>
					<switch class="switch" color="#5B8FF9" :checked="bestMode" @change="onBestChange" />
				</view>
				<text class="hint">关：快速档（zlib 6）；开：最佳档（zlib 9）。像素逐字节一致，只是体积不同。</text>
			</template>
			<template v-else>
				<tool-slider
					label="质量"
					:spaced="true"
					:value="quality"
					:min="10"
					:max="100"
					:step="5"
					@changing="onQualityChanging"
					@change="onQualityChange"
				/>
				<text class="hint">JPEG 重编码是有损的：质量越低，体积越小、画质越低。</text>
			</template>
		</view>

		<!-- ==================== 不支持的格式 ==================== -->
		<view v-if="sourcePath && format && format !== 'png' && format !== 'jpeg'" class="card">
			<text class="label">暂不支持</text>
			<text class="hint">这个工具只处理 PNG（无损）和 JPEG / JPG（有损质量档）。</text>
		</view>

		<view class="actions">
			<button class="btn btn-primary" :disabled="!canCompress || busy" @click="compress">
				{{ busy ? '压缩中...' : '开始压缩' }}
			</button>
			<button class="btn btn-plain" :disabled="!resultSrc || busy" @click="saveResult">保存到相册</button>
		</view>

		<!-- ==================== 结果 ==================== -->
		<view v-if="resultInfo" class="card">
			<text class="label">结果</text>
			<text class="hint">{{ resultInfo }}</text>
			<view v-if="resultSrc" class="stage stage-white">
				<image class="stage-image" :src="resultSrc" mode="aspectFit"></image>
			</view>
			<text v-if="resultNote" class="hint">{{ resultNote }}</text>
		</view>

		<text v-if="errorText" class="error">{{ errorText }}</text>

		<!-- ==================== 诊断 ==================== -->
		<view class="diag">
			<text class="link" @click="toggleDiag">{{ diagOpen ? '收起诊断信息' : '环境诊断' }}</text>
			<view v-if="diagOpen" class="diag-body">
				<text v-for="line in diagLines" :key="line" class="diag-line">{{ line }}</text>
				<text class="link" @click="refreshDiag">刷新</text>
			</view>
		</view>
	</view>
</template>

<script>
	import { detectImageFormat, analyzePng, optimizePng } from '@/common/pngOptimize.js'
	import { compressJpegBytes, readJpegSize } from '@/common/jpegOptimize.js'
	import ToolSlider from '@/components/tool-slider/tool-slider.vue'
	import {
		chooseImages, getImageSize, readFileBytesStrict, exportPngBytes, exportJpegBytes,
		savePng, releaseImage, getDiagnostics, noteError
	} from '@/common/compressAdapter.js'

	// 大对象放模块作用域：放进 data() 会被 Vue 做响应式代理，几 MB 的字节数组会明显变慢
	let sourceBytes = null
	let sourceAnalyze = null
	let resultBytes = 0

	const FORMAT_LABELS = { png: 'PNG', jpeg: 'JPEG', gif: 'GIF', webp: 'WebP' }

	export default {
		components: { ToolSlider },
		data() {
			return {
				sourcePath: '',
				sourceSrc: '',
				format: '',
				sourceInfo: '',
				sourceAnimated: false,
				sourceBitDepth: 8,
				sourcePixels: 0,
				sourceBroken: false,
				bestMode: false,
				quality: 80,
				resultSrc: '',
				resultInfo: '',
				resultNote: '',
				busy: false,
				errorText: '',
				diagOpen: false,
				diagLines: []
			}
		},
		computed: {
			canCompress() {
				if (!this.sourcePath || this.sourceBroken) return false
				if (this.format === 'jpeg') return true
				if (this.format === 'png') return !this.sourceAnimated && this.sourceBitDepth !== 16
				return false
			}
		},
		onUnload() {
			this.releaseResult()
			sourceBytes = null
			sourceAnalyze = null
			resultBytes = 0
		},
		methods: {
			async pickImage() {
				if (this.busy) return
				this.resetForNewImage()

				let paths = []
				try {
					paths = await chooseImages(1)
				} catch (error) {
					this.fail('选择图片失败', error, this.pickHint(error))
					return
				}
				if (!paths || !paths.length) return

				const path = paths[0]
				let bytes = null
				try {
					bytes = await readFileBytesStrict(path)
				} catch (error) {
					// PNG / JPEG 都要原始字节（纯 JS 编解码），读不到就做不了
					const guessed = this.guessFormat(path)
					this.sourcePath = path
					this.sourceSrc = path
					this.format = guessed
					this.sourceBroken = true
					this.sourceInfo = this.buildSourceInfo(guessed, 0, 0, null)
					this.fail(
						'读取图片失败',
						error,
						'请把环境诊断里的「源路径 / 最近一次错误」反馈给开发者'
					)
					return
				}

				const format = detectImageFormat(bytes)
				sourceBytes = bytes
				let width = 0
				let height = 0

				if (format === 'png') {
					const info = analyzePng(bytes)
					if (!info.ok) {
						this.sourcePath = path
						this.sourceSrc = path
						this.format = 'png'
						this.sourceBroken = true
						this.sourceInfo = 'PNG · ' + this.formatSize(bytes.length)
						this.fail('PNG 解析失败', new Error(info.message || info.reason))
						return
					}
					sourceAnalyze = info
					this.sourceAnimated = info.animated
					this.sourceBitDepth = info.bitDepth
					width = info.width
					height = info.height
				} else if (format === 'jpeg') {
					// 直接扫 SOF 拿尺寸，不解码像素；读不到再退回平台
					const size = readJpegSize(bytes)
					if (size) {
						width = size.width
						height = size.height
					} else {
						try {
							const info = await getImageSize(path)
							width = info.width
							height = info.height
						} catch (error) {
							width = 0
							height = 0
						}
					}
				}

				this.sourcePath = path
				this.sourceSrc = path
				this.format = format
				this.sourcePixels = (width || 0) * (height || 0)
				this.sourceInfo = this.buildSourceInfo(format, width, height, bytes.length)
				this.refreshDiag()
			},

			onBestChange(event) {
				this.bestMode = event.detail.value
			},

			onQualityChanging(value) {
				this.quality = value
			},

			onQualityChange(value) {
				this.quality = value
			},

			async compress() {
				if (!this.sourcePath || this.busy) return
				if (this.format === 'png') {
					await this.compressPng()
					return
				}
				if (this.format === 'jpeg') {
					await this.compressJpegSource()
				}
			},

			async compressPng() {
				if (!sourceBytes) {
					this.fail('没有读到图片数据', new Error('sourceBytes 为空'))
					return
				}
				this.busy = true
				this.errorText = ''
				this.releaseResult()
				uni.showLoading({ title: this.bestMode ? '最佳压缩中...' : '压缩中...' })
				// Loading 是异步绘制的；同步压缩会占满 JS 线程，先让遮罩画出来
				await new Promise((resolve) => setTimeout(resolve, 30))

				try {
					const result = optimizePng(sourceBytes, { mode: this.bestMode ? 'best' : 'fast' })
					if (!result.ok) {
						uni.hideLoading()
						this.fail('压缩失败', new Error(this.reasonText(result)))
						return
					}

					resultBytes = result.after
					if (!result.optimized) {
						this.resultInfo = '原始 ' + this.formatSize(result.before) + '，没有更小的无损编码'
						this.resultNote = result.note || '这张图已经接近最优，未改写文件'
						this.refreshDiag()
						return
					}

					const output = await exportPngBytes(result.bytes)
					this.resultSrc = output.src
					const saved = result.before - result.after
					const percent = result.before ? Math.round((saved * 100) / result.before) : 0
					this.resultInfo =
						'原始 ' + this.formatSize(result.before) +
						' → 输出 ' + this.formatSize(result.after) +
						'（省 ' + percent + '%）'
					this.resultNote = this.strategyText(result)
					this.refreshDiag()
				} catch (error) {
					uni.hideLoading()
					this.fail('压缩失败', error)
				} finally {
					uni.hideLoading()
					this.busy = false
				}
			},

			async compressJpegSource() {
				if (!sourceBytes) {
					this.fail('没有读到图片数据', new Error('sourceBytes 为空'))
					return
				}
				// 50MP 纯 JS 处理峰值内存能到 GB 级，先让用户确认一次
				if (this.sourcePixels > 24000000) {
					const confirmed = await new Promise((resolve) => {
						uni.showModal({
							title: '处理大图',
							content:
								'这张图约 ' + Math.round(this.sourcePixels / 1e6) +
								' MP，处理可能需要几十秒并占用大量内存，确定继续？',
							success: (res) => resolve(!!res.confirm),
							fail: () => resolve(false)
						})
					})
					if (!confirmed) return
				}
				this.busy = true
				this.errorText = ''
				this.releaseResult()
				uni.showLoading({ title: '压缩中...' })
				await new Promise((resolve) => setTimeout(resolve, 30))

				try {
					const result = compressJpegBytes(sourceBytes, { quality: this.quality })
					if (!result.ok) {
						uni.hideLoading()
						this.fail('压缩失败', new Error(this.reasonText(result)))
						return
					}

					const output = await exportJpegBytes(result.bytes)
					resultBytes = result.after
					this.resultSrc = output.src

					const percent = result.before
						? Math.round(((result.before - result.after) * 100) / result.before)
						: 0
					let text = '原始 ' + this.formatSize(result.before) + ' → 输出 ' + this.formatSize(result.after)
					text += percent > 0 ? '（省 ' + percent + '%）' : '（没有变小）'
					this.resultInfo = text

					let note = '有损 · 质量 ' + result.quality + ' · 输出 ' + result.width + ' × ' + result.height
					if (result.orientation !== 1) note += ' · 已按 EXIF 方向旋转'
					note += ' · EXIF / ICC 元数据会移除'
					this.resultNote = note
					this.refreshDiag()
				} catch (error) {
					uni.hideLoading()
					this.fail('压缩失败', error, '可换一张 JPEG 再试')
				} finally {
					uni.hideLoading()
					this.busy = false
				}
			},

			async saveResult() {
				if (!this.resultSrc || this.busy) return
				try {
					const name = this.format === 'jpeg' ? 'compressed.jpg' : 'compressed.png'
					await savePng(this.resultSrc, name)
					uni.showToast({ title: '已保存', icon: 'success' })
				} catch (error) {
					this.fail('保存失败', error)
				}
			},

			/** 换图 / 离开页面时必须回收自己写出的文件（App 持久化、小程序 10MB 配额） */
			releaseResult() {
				if (this.resultSrc && this.resultSrc !== this.sourceSrc) releaseImage(this.resultSrc)
				this.resultSrc = ''
				this.resultInfo = ''
				this.resultNote = ''
			},

			resetForNewImage() {
				this.releaseResult()
				this.errorText = ''
				this.sourcePath = ''
				this.sourceSrc = ''
				this.format = ''
				this.sourceInfo = ''
				this.sourceAnimated = false
				this.sourceBitDepth = 8
				this.sourcePixels = 0
				this.sourceBroken = false
				this.busy = false
				sourceBytes = null
				sourceAnalyze = null
				resultBytes = 0
			},

			buildSourceInfo(format, width, height, bytes) {
				const parts = [FORMAT_LABELS[format] || '未知格式']
				if (width && height) parts.push(width + ' × ' + height)
				if (format === 'png' && sourceAnalyze) {
					if (sourceAnalyze.animated) parts.push('动图')
					parts.push(sourceAnalyze.bitDepth + ' 位')
					parts.push('颜色类型 ' + sourceAnalyze.colorType)
				}
				parts.push(this.formatSize(bytes))
				return parts.join(' · ')
			},

			formatSize(bytes) {
				if (bytes === null || bytes === undefined) return '未知'
				if (bytes < 1024) return bytes + ' B'
				if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
				return (bytes / 1024 / 1024).toFixed(2) + ' MB'
			},

			strategyText(result) {
				let strategy
				if (result.strategy === 'palette') {
					strategy = '调色板 ' + result.bitDepth + ' 位' +
						(result.paletteSize ? '（' + result.paletteSize + ' 色）' : '')
				} else if (result.strategy === 'rgb') {
					strategy = '真彩 RGB'
				} else if (result.strategy === 'gray') {
					strategy = '灰度'
				} else if (result.strategy === 'gray-alpha') {
					strategy = '灰度 + alpha'
				} else if (result.strategy === 'rgba') {
					strategy = '真彩 + alpha'
				} else {
					strategy = result.strategy
				}
				const text = '无损 · ' + strategy + ' · zlib ' + result.level
				return result.note ? text + '；' + result.note : text
			},

			reasonText(result) {
				const messages = {
					'animated': '动图 PNG（APNG）暂不支持',
					'interlaced': '隔行扫描的 PNG 暂不支持',
					'unsupported-bit-depth': '暂不支持 16 位或这种颜色类型 / 位深的 PNG',
					'too-large': '图片超过 600 万像素，暂不支持',
					'corrupt': 'PNG 数据不完整或已损坏',
					'decode-failed': 'PNG 像素解码失败',
					'encode-failed': 'PNG 重编码失败',
					'not-png': '不是 PNG 文件',
					'not-jpeg': '不是 JPEG 文件',
					'unsupported-chunk': 'PNG 里有不认识的必需数据块'
				}
				// 两个优化器都会带具体的中文 message（尺寸上限也不同），优先用它
				return result.message || messages[result.reason] || '压缩失败'
			},

			pickHint(error) {
				const text = String((error && (error.message || error)) || '')
				if (/permission|auth deny|denied|权限/i.test(text)) return '请在系统设置里允许访问相册'
				return ''
			},

			/** 读不到字节时按扩展名猜格式（App 端路径通常保留扩展名） */
			guessFormat(path) {
				const text = String(path || '').split('?')[0].toLowerCase()
				if (text.slice(-4) === '.png') return 'png'
				if (text.slice(-4) === '.jpg' || text.slice(-5) === '.jpeg') return 'jpeg'
				if (text.slice(-4) === '.gif') return 'gif'
				if (text.slice(-5) === '.webp') return 'webp'
				return 'unknown'
			},

			toggleDiag() {
				this.diagOpen = !this.diagOpen
				if (this.diagOpen) this.refreshDiag()
			},

			refreshDiag() {
				const info = getDiagnostics()
				this.diagLines = [
					'平台：' + info.platform + '（' + info.system + '）',
					'源路径：' + (this.sourcePath || '未选图'),
					'源格式：' + (FORMAT_LABELS[this.format] || this.format || '未选图'),
					'源字节：' + (sourceBytes ? sourceBytes.length : '未知'),
					'源尺寸：' + (sourceAnalyze ? sourceAnalyze.width + ' × ' + sourceAnalyze.height : '未知'),
					'源颜色类型 / 位深：' + (sourceAnalyze ? sourceAnalyze.colorType + ' / ' + sourceAnalyze.bitDepth : '未知'),
					'输出字节：' + (resultBytes || 0),
					'最近一次错误：' + (info.lastError || '无')
				]
			},

			fail(title, error, hint) {
				const message = (error && (error.message || error)) || title
				this.errorText = hint ? message + '（' + hint + '）' : message
				noteError(title + '：' + message)
				if (this.diagOpen) this.refreshDiag()
				uni.showToast({ title, icon: 'none' })
				console.error(title, error)
			}
		}
	}
</script>

<style>
	.page {
		min-height: 100vh;
		padding: 32rpx 24rpx 64rpx;
		box-sizing: border-box;
		background-color: #F5F6FA;
	}

	.card {
		margin-bottom: 24rpx;
		padding: 32rpx 28rpx;
		background-color: #FFFFFF;
		border-radius: 20rpx;
		box-shadow: 0 4rpx 16rpx rgba(31, 35, 41, 0.06);
	}

	.label {
		display: block;
		font-size: 30rpx;
		font-weight: 500;
		color: #1F2329;
	}

	.hint {
		display: block;
		margin-top: 10rpx;
		font-size: 24rpx;
		line-height: 36rpx;
		color: #8F9299;
	}

	.row {
		display: flex;
		flex-direction: row;
		align-items: center;
		justify-content: space-between;
	}

	.switch-row {
		margin-top: 20rpx;
	}

	.switch {
		transform: scale(0.85);
	}

	.slot {
		flex: 1;
		height: 220rpx;
		margin-right: 20rpx;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		background-color: #F2F3F7;
		border-radius: 16rpx;
		overflow: hidden;
	}

	.slot:last-child {
		margin-right: 0;
	}

	.slot-wide {
		width: 100%;
		height: 300rpx;
		margin: 20rpx 0 0;
	}

	.slot-hover {
		opacity: 0.7;
	}

	.slot-image {
		width: 100%;
		flex: 1;
	}

	.slot-plus {
		font-size: 56rpx;
		color: #B6BAC3;
	}

	.actions {
		margin-bottom: 24rpx;
		display: flex;
		flex-direction: row;
	}

	.btn {
		flex: 1;
		margin: 0 8rpx;
		font-size: 30rpx;
		border-radius: 44rpx;
	}

	.btn-primary {
		background-color: #5B8FF9;
		color: #FFFFFF;
	}

	.btn-primary[disabled] {
		background-color: #B9CFFB;
		color: #FFFFFF;
	}

	.btn-plain {
		background-color: #FFFFFF;
		color: #5A5F6B;
	}

	.btn-plain[disabled] {
		color: #B6BAC3;
	}

	.stage {
		margin-top: 20rpx;
		height: 420rpx;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 20rpx;
		overflow: hidden;
	}

	.stage-white {
		background-color: #FFFFFF;
		border: 2rpx solid #E6E8EE;
	}

	.stage-image {
		width: 100%;
		height: 100%;
	}

	.link {
		display: block;
		margin-top: 20rpx;
		font-size: 26rpx;
		color: #5B8FF9;
	}

	.error {
		display: block;
		margin-bottom: 16rpx;
		padding: 20rpx 24rpx;
		font-size: 24rpx;
		line-height: 36rpx;
		color: #E8684A;
		background-color: #FDF0EC;
		border-radius: 16rpx;
	}

	.diag {
		margin-top: 8rpx;
	}

	.diag-body {
		margin-top: 12rpx;
		padding: 20rpx 24rpx;
		background-color: #F2F3F7;
		border-radius: 16rpx;
	}

	.diag-line {
		display: block;
		font-size: 22rpx;
		line-height: 34rpx;
		color: #5A5F6B;
	}
</style>
