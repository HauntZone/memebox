# jpeg-js 0.4.4

来源：https://github.com/jpeg-js/jpeg-js（npm: `jpeg-js@0.4.4`）

`common/jpegJs.js` 是把 npm 包里的 `lib/decoder.js` 与 `lib/encoder.js` **原样**放进函数作用域后
导出的 ESM 单文件。只加了 `const module = undefined` / `const window = undefined` 两个局部变量，
防止它在 WebView 里往 `window` 上挂全局；两个源文件的代码本身没有改动。

升级步骤：重新下载 `lib/decoder.js`、`lib/encoder.js`，按同样的包装拼成 `jpegJs.js`；
升级后跑 `test/jpegOptimize.test.mjs`。

## 各部分的许可证

- **包整体**（本文件下方）：BSD-3-Clause，Copyright (c) 2014 Eugene Ware
- **`lib/decoder.js`**：Apache License 2.0，Copyright 2011 notmasteryet
  （完整的 Apache-2.0 声明保留在 `common/jpegJs.js` 的源文件头部）
- **`lib/encoder.js`**：Adobe 的 BSD-3-Clause 变体，Copyright (c) 2008 Adobe Systems Incorporated
  （完整声明保留在 `common/jpegJs.js` 的源文件头部）

---

Copyright (c) 2014, Eugene Ware
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.
3. Neither the name of Eugene Ware nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY EUGENE WARE ''AS IS'' AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL EUGENE WARE BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
