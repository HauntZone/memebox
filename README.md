# MeMeBox 工具箱

~~是不是meme会好点其实~~

基于 uni-app（Vue 3）开发的移动端小工具箱（其实也支持网页但需要自行部署，包含**幻影坦克**、**光棱坦克**，
**摸头表情制作**、**魔法阵**，图片压缩，二维码生成、计算器等~~常用~~小工具。

## 使用须知

图片经聊天软件按「图片」发送时会被重新压缩，以上几个工具的产物都会受影响：幻影坦克的透明
通道会被拍平，光棱坦克的亮度带会被抹平，写入的元数据也会一并丢失；摸头表情的 GIF 在部分
查看器里可能只显示第一帧；魔法阵是细线条，重压缩后线条会糊、辉光会断。

1. **发送与保存请使用「原图」或「文件」方式**，不要按普通图片发送。
2. **请在能看到深浅两种背景的环境下查看**（如聊天气泡与点开后的全屏大图）。在系统相册、
   浏览器白底等背景固定的查看器中，透明 PNG 与普通图片无异。

## 项目结构

```
pages/
  index/          首页。主包只保留它一个页面，启动最快
  tools/          分包：二维码、计算器
  image/          分包：幻影坦克、光棱坦克、摸头表情、魔法阵、图片压缩
                  （共用同一套图像内核与 PNG / GIF 编码，因此放在同一分包）
components/       tool-slider：自研触摸滑块（原生 <slider> 的圆点过小，难以按准）
common/
  phantomTank.js   幻影坦克算法        ┐
  prismTank.js     光棱坦克算法        │
  petpet.js        摸头表情五帧合成     │ 纯逻辑：不涉及 uni.* / DOM，
  imageGeometry.js 尺寸/裁剪/合成/降采样 │ 输入输出均为普通数据结构，可直接测试
  colorQuantize.js 中位切分量化        │
  gifWriter.js     GIF89a 容器 + LZW   │
  calculator.js    计算器              │
  sliderMath.js    滑块取值换算         ┘
  petpetHands.js   五帧手部素材（base64 内嵌）
  magicShape.js    光栅化原语（距离场覆盖率、描边、贴图、模糊、辉光）┐ 魔法阵专用；
  magicRunes.js    符文的构字法生成                              │ 与另外三个工具
  magicFont.js     矢量描边字体（纯数据，只有大写）               │ 不共用图像内核
  magicText.js     字形解析 / 环上排版 / 光栅化排版（纯逻辑）      │
  magicCircle.js   图层模型 / 预设 / 渲染 / 逐帧 / GIF 组装        ┘
  pngReader.js    从文件字节纯 JS 解 PNG ┐
  pngWriter.js    手写 PNG 字节（含 tEXt）│ 平台无关；pngReader / pngWriter / pako
  pngOptimize.js  PNG 无损重编码          │ 同时服务于 PNG 读取与图片压缩
  pako.js         deflate（vendored）    ┘
  jpegOptimize.js JPEG 有损重编码（EXIF 方向烘焙）┐ 图片压缩专用
  jpegJs.js       JPEG 编解码（vendored）        ┘
  imagePlatform.js  **唯一的平台代码**：选图 / 读像素 / 导出文件 / 存相册
  *Adapter.js       薄壳，把 canvas id 与文件名前缀填入上面那个文件
```

## 第三方代码


| 库                                                         | 版本  | 用途                     | 许可证                           |
| ---------------------------------------------------------- | ----- | ------------------------ | -------------------------------- |
| [uQRCode](https://github.com/Sansnn/uQRCode)               | 4.0.7 | 二维码生成               | Apache-2.0                       |
| [pako](https://github.com/nodeca/pako)                     | 2.1.0 | deflate，写入 PNG 时使用 | MIT + Zlib                       |
| [jpeg-js](https://github.com/jpeg-js/jpeg-js)              | 0.4.4 | JPEG 纯 JS 编解码        | BSD-3 / Apache-2.0 / Adobe BSD-3 |
| [meme-generator](https://github.com/MeetWq/meme-generator) | —    | 摸头表情的五帧手部素材   | MIT                              |

代码库均以**单文件纯 JS** 形式 vendored 在 `common/` 下（本项目不使用 npm），素材与许可证原文
一并存放于 `common/*.LICENSE.md`。

算法参考：
[掘金 · 幻影坦克算法说明](https://juejin.cn/post/7304635193419972618) ·
[MATLAB Central · 彩色 ARGB 完整代码](https://ww2.mathworks.cn/matlabcentral/answers/490540-how-to-generate-an-argb-mirage-tank) ·
[TankFactory/Mirage_Decode](https://github.com/TankFactory/Mirage_Decode)（MIT，光棱坦克）·
[meme-generator](https://github.com/MeetWq/meme-generator)（MIT，摸头表情）。
