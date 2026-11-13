# 纯逻辑验证

`tanks.test.mjs` 覆盖 `common/prismTank.js`、`common/imageGeometry.js` 和 `common/phantomTank.js`
三个纯逻辑模块（光棱坦克编码/显形、几何、幻影坦克回归）。

**它不需要 node，也不需要 npm。** 这个项目本身没有工具链，但 VS Code 装了的话，
它自带的 Electron 可以当 node 用 —— 只要设 `ELECTRON_RUN_AS_NODE=1`：

```bash
CODE="/c/Users/HauntZone/AppData/Local/Programs/Microsoft VS Code/Code.exe"

# 纯逻辑模块是 ESM，而仓库里没有 package.json，node 会把 .js 当 CommonJS，
# 所以复制到临时目录、配一个 {"type":"module"} 再跑
T=$(mktemp -d)
cp common/prismTank.js common/imageGeometry.js common/phantomTank.js "$T/"
cp common/pngWriter.js common/pngReader.js common/pako.js "$T/"   # PNG 的读写要用
cp test/tanks.test.mjs "$T/"
printf '{"type":"module"}' > "$T/package.json"

ELECTRON_RUN_AS_NODE=1 "$CODE" "$T/tanks.test.mjs"
```

退出码 0 = 全部通过。改过这几个内核之后请跑一遍。

## 滑块取值换算

`sliderMath.test.mjs` 覆盖 `common/sliderMath.js`（`<tool-slider>` 组件用的值 ↔ 位置换算）。
它不依赖别的模块，临时目录里只要这两个文件：

```bash
CODE="/c/Users/HauntZone/AppData/Local/Programs/Microsoft VS Code/Code.exe"

T=$(mktemp -d)
cp common/sliderMath.js test/sliderMath.test.mjs "$T/"
printf '{"type":"module"}' > "$T/package.json"

ELECTRON_RUN_AS_NODE=1 "$CODE" "$T/sliderMath.test.mjs"
```

它盯的是两处真会错的地方：**对比度 `min=-255 / step=5` 时两端必须恰好可达**（"-255 + 102×5"
在浮点里是 255.00000000000003，会直接显示到界面上），以及**阈值类 `0~255 / step=1` 每个整数
档位都要有对应的触点区间**（否则手指停不到具体值）。窄屏那一档（轨道按 258px 算）也在里面 ——
那是现实里最窄的情况。

## 摸头表情（petpet）

`petpet.test.mjs` 覆盖 `common/petpet.js`（五帧合成）、`common/colorQuantize.js`（中位切分量化）、
`common/gifWriter.js`（GIF89a 容器 + LZW）和 `common/petpetHands.js`（内嵌的五帧手部素材）。

```bash
CODE="/c/Users/HauntZone/AppData/Local/Programs/Microsoft VS Code/Code.exe"

T=$(mktemp -d)
cp common/petpet.js common/imageGeometry.js common/colorQuantize.js common/gifWriter.js \
   common/petpetHands.js common/pngReader.js common/pako.js test/petpet.test.mjs "$T/"
printf '{"type":"module"}' > "$T/package.json"

ELECTRON_RUN_AS_NODE=1 "$CODE" "$T/petpet.test.mjs"
```

机器上装了 node 的话 `node petpet.test.mjs` 直接能跑 —— 但仓库里没有 `package.json`，
仍然要按上面的办法复制到临时目录再配 `{"type":"module"}`（直接跑 `test/` 下的文件会被当成 CommonJS）。

这一节最值钱的是**测试里那个独立写的 LZW 解码器和 GIF 解析器**：它们是从解码端写的，
不是把 `lzwEncode` 倒过来抄一遍 —— 位序和码长升降只有独立实现能证伪。
除此之外还用 **Windows 的 GDI+**（PowerShell `System.Drawing`）做过一次外部校验：
同一份字节在完全无关的解码器里读出来是 112×112 / 5 帧 / 每帧 6 厘秒 / 颜色正确 / 角落 alpha = 0。

### 不要退化掉的几处

- **LZW 升码长的判据是 `nextCode > (1 << codeSize)`，不是 `>=`**（第 8 节）。解码器的字典
  比编码器慢一格，用 `>=` 会早一格升位，解码器还在按旧码长读，整条流错位、图整个花掉。
  另外位写入必须是 **LSB-first**（和 PNG 相反）。
- **`squish` 的方形基准必须是 `h0`，不能是 `max(w0, h0)`**（第 5 节）。五帧的 `w0` 本来就
  全都 ≥ `h0`，拿 `max` 当基准会算出恒等于 `w0` 的结果 —— `squish` 会变成一个**完全失效的
  死参数**（曾经就是这样）。第 5 节里那条「squish 真的改变宽度」就是防这个。
- **locs 本身就溢出 112 画布**（第 1 帧 12+101=113、33+85=118，第 2 帧 8+110=118），
  溢出部分被裁掉是**参考实现的行为**（PIL 的 `paste` 就是裁），不是 bug（第 6 节）。
- **`disposal` 必须是 2（恢复背景）**（第 10 节）。每帧整幅都带透明区，给 1（不处置）时
  后一帧的透明区会把前一帧透出来，叠成鬼影。
- **手部素材必须是非隔行、位深 8、颜色类型 4/6 的 PNG**，否则 `decodePng` 返回 `null`、
  `getHands()` 里就是一堆 `null`。第 1 节直接盯着「五帧都能解开、都是 112×112」——
  换素材后它红了就说明格式要重转（重转步骤见 `common/petpetHands.LICENSE.md`）。

## 魔法阵（magic circle）

`magicCircle.test.mjs` 覆盖 `common/magicShape.js`（光栅化原语）、`common/magicRunes.js`
（符文构字法）和 `common/magicCircle.js`（图层模型 / 预设 / 渲染 / 逐帧 / GIF 组装）。

```bash
CODE="/c/Users/HauntZone/AppData/Local/Programs/Microsoft VS Code/Code.exe"

T=$(mktemp -d)
cp common/magicShape.js common/magicRunes.js common/magicFont.js common/magicText.js \
   common/magicCircle.js common/imageGeometry.js common/colorQuantize.js common/gifWriter.js "$T/"
cp test/magicCircle.test.mjs "$T/"
printf '{"type":"module"}' > "$T/package.json"

ELECTRON_RUN_AS_NODE=1 "$CODE" "$T/magicCircle.test.mjs"
```

这套**不需要 `pngWriter` / `pako`** —— 魔法阵只生成 RGBA，写出 PNG 字节完全在平台层里做。

自定义文字和图片上传之后，**这套测试的确定性判据变了**：原来是「同种子必然同图」，现在用户注入
的文字和图片不属于种子，改成了**「同一份参数 + 同一份注入内容 → 逐字节相同」**（第 16 节）。
所以图片和字形蒙版是**当成输入注入**的，渲染器自己不去取 —— 这样它们仍然全在纯逻辑层可测，
平台那一步（`readPixels` / `rasterizeGlyphs`）才需要真机。

`imagePlatform.js` 里的 `rasterizeGlyphs` **测不了**（要画布），但它的纯计算部分
（`planGlyphCanvas` / `sliceGlyphCells` / `cropToInk`）刻意抽到了 `magicText.js`，第 17 节盯着。

第 10 节会打印性能基准（各尺寸的渲染耗时、默认档 GIF 的组装耗时与体积），是判断
「能不能再往上调帧数 / 边长」的依据 —— 改动画参数后对比一下，别凭感觉调。

### 不要退化掉的几处

- **覆盖率是 `clamp(halfWidth + 0.5 - d, 0, 1)`，斜坡宽度不能改**（第 2 节）。这个形状不是
  随手取的：它让一条线的有效宽度**恰好等于 `2 × halfWidth`**，抗锯齿只把边缘抹匀、不改粗细。
  斜坡写宽或写窄，线会静默地变粗变细 —— 单张图上看不出来，只有量面积才发现。第 2 节量的是
  「长度加倍时面积增量 = 增量长度 × 有效宽度」，圆帽的贡献被相减消掉，不依赖任何形状假设。
- **模糊必须走三段缓冲，纵向那一趟不能边读边写**（第 5 节）。滑动窗口要减掉的那一行如果
  就是自己刚写过的，和值会被自己的输出污染。第 5 节的「横竖对称」和「峰值回到原位置」
  是专门盯这个的 —— 单个亮点的模糊结果必须各向同性。
- **辉光是按模糊结果的峰值归一化到 `peak`，不是乘一个系数再夹到 1**（第 5 节）。夹取会让
  光晕在芯线附近整片饱和，变成「一条更糊的实心线 + 硬边截止」，实测曲线是 255,255,27,0
  这种断崖。第 5 节量的是**线性度**（线外同一像素的 alpha 与 peak 成正比、且不顶到 255），
  饱和会立刻打破它。
- **墨迹的纵向范围必须落在 0.1 网格上**（第 6 节）。主干和斜枝都要过 `snap()`，取 0.05 / 0.95
  会被吸附成 0.1 / 0.9，主干就比枝短一截（踩过一次）。
- **每层的 `spin` 必须是整数圈/循环**（第 7 节）。这是旋转 GIF 无缝的**构造性**保证：
  循环走完每层恰好转整数圈，自然回到起点。改成小数转速，首尾帧会差出一个角度，接缝处会跳。
- **渲染函数只接受种子，不许摸 `Math.random`**（第 1 节）。「同种子同图」是这个工具能被
  这样测试的唯一理由，也是用户看到种子号之后能复现的前提。
- **`stampImage` 的贴图外缘要落在源图首尾像素的外缘（-0.5 / w-0.5），不是像素中心**（第 13 节）。
  映射到中心会让贴出来的图**大一个像素**、而且第一个像素被整个取到、alpha 直接顶满 —— 边缘是
  硬边没有渐隐。这条很隐蔽，是靠「转整整一圈等于不转」暴露的：两个角度的包围盒差了一个像素。
- **`stampImage` 的采样必须预乘**（累积 `rgb × a` 再除回去，第 13 节）。直接对 rgb 加权的话，
  透明像素的 rgb(0,0,0) 会被算进去，边缘发黑 —— 照片裁圆、字形蒙版这类输入全靠这一点。
  第 13 节量的是「半透明边缘的红通道不许变暗」。
- **合成顺序是「辉光 → 图片 → 线条」**（第 15 节）。图片垫在线条之下，阵的线条把图框住；
  反过来的话星形会糊在脸上。因为图片也要合成，`renderFigure` 不能因为 `glow = 0` 就提前返回。
- **字形的「上」必须朝外**（第 12 节）。方向反了整圈字就是倒的 —— 这条是「文字上朝外」
  这个视觉语言的定义，靠「字形顶端的点半径大于底端」来量。
- **`planGlyphCanvas` 的列数要有上限**（第 17 节）。没上限的话 40 个字会排成一条几千像素的
  长条，超过某些端的画布尺寸上限；而且它的尺寸必须和页面 `prepareCanvas` 传的**完全一致**，
  否则 App 端旧版 canvas 按 CSS 尺寸绘制、读回来的是错像素。

## 图片压缩（pngOptimize）

`pngOptimize.test.mjs` 覆盖 `common/pngOptimize.js`（PNG 无损重编码）和
`common/pngReader.js` 的加法式扩展（调色板 / 灰度 1/2/4 位、tRNS 颜色键）。
JPEG 有损档是另一套纯逻辑，见下面的 `jpegOptimize.test.mjs`。

```bash
CODE="/c/Users/HauntZone/AppData/Local/Programs/Microsoft VS Code/Code.exe"

T=$(mktemp -d)
cp common/pngOptimize.js common/pngReader.js common/pngWriter.js common/pako.js "$T/"
cp test/pngOptimize.test.mjs "$T/"
printf '{"type":"module"}' > "$T/package.json"

ELECTRON_RUN_AS_NODE=1 "$CODE" "$T/pngOptimize.test.mjs"
```

**改过 `pngReader.js` 之后，`tanks.test.mjs` 和 `petpet.test.mjs` 也必须重跑**：
两个模块共用它，扩展是加法式的，但这条回归不能省。

### 不要退化掉的几处

- **每个候选都必须解码回来逐字节比对**（第 10、19 节）。调色板打包/行过滤错一位，
  肉眼往往看不出来，跳过校验等于把静默 bug 卖出去。校验不过就退回原图。
- **过滤器评分是有符号绝对值和**（第 4 节）。无符号和会把 255 当成大数，选出更差的过滤器。
- **亚字节位深的 `bpp` 是 1，不是通道数**（第 15 节）。1 位图一个字节里装 8 个像素。
- **调色板 MSB-first、末字节未用位清零**（第 7 节）；tRNS 尾部 255 要截掉（第 8 节）。
- **alpha=0 但 RGB 不同的像素不能合并**（第 9 节），否则就不是「逐字节无损」。
- **tEXt 原字节照抄**（第 12、18 节）。光棱坦克的显形参数是裸文本，解析重写会让它读不出来。
- **未知 critical 块要拒绝，unsafe 的未知 ancillary 要丢弃**（第 2、12 节）。
- **输出必须是独立精确长度的 `Uint8Array`**（第 19 节）。小程序写文件直接拿 `bytes.buffer`。

## 图片压缩的 JPEG 有损档（jpegOptimize）

`jpegOptimize.test.mjs` 覆盖 `common/jpegOptimize.js`（JPEG 纯 JS 重编码）和
`common/jpegJs.js`（vendored jpeg-js 0.4.4）。**不会调用任何平台 API**。

```bash
CODE="/c/Users/HauntZone/AppData/Local/Programs/Microsoft VS Code/Code.exe"

T=$(mktemp -d)
cp common/jpegJs.js common/jpegOptimize.js test/jpegOptimize.test.mjs "$T/"
printf '{"type":"module"}' > "$T/package.json"

ELECTRON_RUN_AS_NODE=1 "$CODE" "$T/jpegOptimize.test.mjs"
```

### 不要退化掉的几处

- **解码必须带 `useTArray: true`**（第 1 节）。jpeg-js 默认走 Node 的 `Buffer`，
  小程序 / 浏览器没有它；打开这个选项后三端拿到同一份 `Uint8Array`。
- **EXIF orientation 必须烘焙进像素**（第 3、4、5 节）。重编码会丢掉 EXIF，不处理的话
  手机竖拍照片会躺倒；5~8 还会交换宽高。8 种方向逐像素钉死，大端/小端 EXIF 都测。
- **尺寸上限要在解码前判**（第 7 节）。纯 JS 解码是整幅 RGBA（12MP = 48MB），
  先扫 SOF 拿宽高，超限直接拒绝，别先分配再发现。
- **输入不能被修改**（第 7 节），输出必须是独立精确缓冲（第 6 节）。

## 页面脚本自检（`pageCheck.mjs`）

上面几套测的都是 `common/` 里的纯逻辑。**页面脚本以前被认为「没法这样测」，其实有一部分可以** ——
这个脚本把每个页面 `.vue` 里的 `<script>` 抽出来**真跑一遍**，用假上下文（`uni` 的桩、空的
`data()` 结果、`$nextTick`）把每个生命周期钩子、每个方法、每个计算属性都调一次。

```bash
node test/pageCheck.mjs              # 检查全部页面
node test/pageCheck.mjs pages/image/magic-circle/magic-circle.vue   # 只查一个
```

退出码 0 = 干净。它会报两类问题：

1. **import 了不存在的导出**（模块解析错误）；
2. **引用了不存在的标识符**（运行时 ReferenceError）。

**这两类 `node --check` 都抓不到** —— 它只查语法。而它们恰恰是最容易犯的错：把一个函数从
平台层挪到纯逻辑层时忘了改 import；删掉一个没用的模块级变量后漏改了引用它的地方。
**这个脚本就是为这两次真实事故写的**，写完之后专门把 bug 塞回去验证过它确实会红。

**它不证明页面能正常跑。** 布局、平台 API 的真实行为、交互手感、性能 —— 这些仍然只能在
HBuilderX 里看。别把「`pageCheck` 过了」当成「页面已测过」。

## 为什么值得留着

这几个模块是纯函数、无平台依赖，所以能在 App / 小程序 / H5 之外直接验证。

页面部分**没有全测的办法**，但也不等于完全测不了：`pageCheck.mjs` 能把页面脚本真跑一遍，
抓「悬空引用 / import 解析不了」。剩下的（布局、平台 API 的真实行为、交互手感）仍然只能在
HBuilderX 里跑真机 —— 别拿「没法验证」当借口，也别拿「pageCheck 过了」当页面测过了。

它同时是 **`common/phantomTank.js` 那次拆分的回归护栏**：`imageGeometry.js` 把
`planSize` / `coverRect` / `composite` 搬了出去，`phantomTank.js` 只做 re-export，
测试里有一整节（第 11 节）专门盯着这个文件的行为不变。

## 已知的、被测试固定下来的行为

- 里图往返误差是**对称的 ±半格**（`255/里图色阶端`，默认约 10.6 级），里图位 RMSE 约 3.05。
  编码取整必须是 `Math.round`（和参考实现的着色器一致），改成 `floor` 会引入系统性的
  −0.5 级偏置 —— 里图那半像素显形时被放大 10.6 倍，整张偏暗约 4 级。第 20 节盯着这个。
- 阈值框对的时候，显形结果里落在带内的像素**精确占 50%**（棋盘格各占一半）。
  页面就是拿这个当显形是否正确的判据。
- 幻影坦克的 `gainBlack` 默认 0.3，所以「两张相同的图」并不会得到完全不透明的结果
  （那是设计如此，见 CLAUDE.md 的算法说明）；要完全不透明得显式传 `gainBlack: 1`。

## 不要退化掉的几处（第 13、14、15、16 节就是为此存在的）

- **编码和解码都必须和参考实现的着色器逐字节一致**（第 18、20 节）。这两节把
  `encodeFS` / `scaleFS` / `fillFS` 逐行直译成 JS（刻意不参考我们的写法），再和
  `encode` / `decode` 比字节 —— 这是「照搬」唯一靠谱的证明方式。
  **它们红了就是偏离了参考实现，不是"优化"。**
  - 解码四处最容易漏、肉眼看不出差别的细节：alpha 要一起加权（`vec4 sum`）、越界邻居要
    夹到边上而不是跳过（`CLAMP_TO_EDGE`）、ltavg 的占位值是透明不是黑色、双缓冲。
  - 编码的坑在**取整**：参考实现两条路径不一致，回退用 `floor`、WebGL 着色器写回 8 位
    纹理时是**四舍五入**。照抄过 floor，结果 36% 的通道低 1 级、整张偏暗约 4 级。
    第 20 节里那条「数据能区分 floor 和 round」就是防止这节被测成空转。
- **填充质量有个数值基准**（第 13 节）：填充位 RMSE 7.57 / PSNR 32.91 dB。**改填充之前
  先想清楚是不是有意的；改了之后必须同步更新这里的基准值**，否则下一个人会以为是回归。
  （这两个数曾经和测试里断言的值对不上，改的时候只改了一边 —— 别再来一次。）
- **`downsampleImage` 必须做块平均，不能改成按步长抽样**（第 14 节）。光棱坦克的合成图
  是棋盘格，偶数步长抽样会整张只取到同一类像素（要么全表图、要么全里图）。
- **显形侧缩小只能用 `sampleImageOddStep` 的奇数步长整点抽样，不能用 `resizeCoverImage`**
  （第 25 节）。双线性插值会把相邻的表图/里图像素平均进两带之间的空档，落带比例从 50%
  崩到个位数 —— 实测缩 **0.1%** 就已经只剩 9.8%，缩一半是 10.1%，**缩多少都一样废**，
  不存在「轻微缩小还能用」。偶数步长抽样同样全废（只取到同一奇偶类），所以步长只能取
  1/3/5/7…（代价是 1.5 倍超限会直接抽成 1/3，1080 档和 720 档同结果）。另外**抽样只对
  标准棋盘格（间隔 1）成立**：间隔 ≥2 时条纹周期是 gap+1，奇数步长可能与它共振只抽到
  表图，而显形侧读不到间隔（元数据里没这一位），只能靠界面文案交代。
  这条曾经是**显形侧默认按长边上限缩小**造成的真 bug：制作页选 1440 做的图，拿到显形页
  （上限还是 720）就显不出来，而制作页的「模拟显形」预览不缩放、看着完全正常。
- **预设格式和 tEXt 块必须和参考实现互通**（第 15、16 节）。写的是**裸文本**，
  没有规范要求的 `关键字\0` 前缀 —— 这是为了和参考实现互认，不要"顺手修成规范的"。
  另外参考实现写非零对比度时用的是 `toString(16)`，小数会产生超过 5 位的预设串并
  反过来解错阈值；我们**故意不跟它 bug 兼容**，改成四舍五入。测试里把「带非零对比度的
  预设仍是 5 位」固定住了，别"优化"掉。
- **对比度是反向闭环，`decodePreset` 解出来的就是 `-C`**（第 17 节）。这不是不对称 bug，
  是「制作时 +C、显形时 −C」的设计。另外 `contrast = -255` 的系数正好是 0，是合法取值，
  代码里拿 `null` 而非 `0` 当"没设置"的哨兵 —— 别改回去。
- **交错参数（slope / gap / isRow）只作用于编码**（第 17 节）。里图占比必须是 `1/(gap+1)`，
  这也是显形诊断的期望值来源。
- **`sharpenFill` 默认必须是关的**（第 19 节）。它是有意偏离参考实现的一套权重，只有用户
  主动打开才启用；测试里有一条「不给这个参数时与显式 false 逐字节相同」盯着这件事。
  它红了说明默认路径被改了 —— 那就破坏了第 18 节的「照搬」承诺。
  另外别指望锐化能补满：原图表图位锐度 4.01，锐化后也只有 1.31。
- **显形结果「一半锐一半糊」是本方法的固有观感**，不是 bug。要量它得用局部锐度
  （像素与四邻均值的差），RMSE/PSNR 看不见。**别用调阈值的方式去治**
  （下界 0→5 会让 RMSE 从 5.72 涨到 42.33）。详见 CLAUDE.md 光棱坦克一节。
- **`detectDecodeRange` 的占比容差不能去掉**（第 21 节）。像素是离散的，`(x+y)%3`
  在长宽不整除 3 的图上只占 33.2% 而非 33.33%，卡死在精确的 `1/(间隔+1)` 上会让边界
  越过里图那一簇、落进表图里 —— 实测 `gap=2` 直接失效，而且**症状是结果看起来"能跑"、
  只是多数了几个百分点的方块**，很难发现。第 21 节里那条「间隔 2 能反推出间隔」盯着它。
- **有损压缩的影响比所有参数加起来大一个数量级**（第 22 节）。第 22 节把量级钉死了：
  无损 37.9 dB，每像素 1 级噪声就掉 8.9 dB。**「显形效果差」先排除压缩，再谈别的。**
  另外 `pickImagesByApi` 里的 `sizeType` 必须恒为 `'original'`（选图时请求 `compressed` 会让平台转成 JPEG），
  这条没有测试能覆盖（平台代码跑不了），只能靠人记住。
