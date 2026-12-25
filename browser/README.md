# 直播 HUD 坐标 OCR（浏览器用户脚本）

![](../img/3.png)

定位条第三数据源的浏览器侧：Tampermonkey 用户脚本。
从队友直播画面的 HUD 坐标文字里 OCR 出 X/Y/Z，经 HTTP 实时推送给 LocatorBar 模组，
弥补实体追踪与 FTB Chunks 都覆盖不到的玩家。

提供两个引擎版本，**推送协议、坐标解析器与中值滤波完全相同**，便于在同一条直播流上对比：

| 文件 | OCR 引擎 | 特点 |
| --- | --- | --- |
| `stream-hud-ocr.user.js` | Tesseract.js（WASM） | 跨浏览器、字符白名单、可调参数多 |
| `stream-hud-ocr-textdetector.user.js` | Chrome 原生 TextDetector（Shape Detection API） | 零下载、速度快、仅 Chromium |

> **用哪个**：优先用 `stream-hud-ocr-textdetector.user.js`——实测识别效果好，且零下载、速度快、不碰 CDN；
> 非 Chromium 浏览器，或误读多 / 背景杂乱的流，再用 `stream-hud-ocr.user.js`（Tesseract.js 版）兜底。

模组侧接收端（NanoHTTPD + `VisionPositions`）已随阶段二实现；模组未启动或 `useVision` 关闭时，脚本推送失败属正常现象，可先行独立运行与调试。

## 两版并存与共享数据

- 两个脚本可同时安装：浮窗与标定覆盖层各自独立 id，但**同一快捷键会在两个脚本里各生效一次**；
- **标定区域与玩家名共享**（存储键 `shocr.region` / `shocr.player`）：任一侧标定或设置玩家名，两侧通用（另一侧刷新页面后生效）；
- 浮窗显隐状态与拖拽位置按脚本各自保存（键名 `badgeVisible` / `badgePos`；Tesseract.js 版存于 `shocr.*` 命名空间，TextDetector 版存于 `shocrtd.*`），互不影响；
- 推送协议完全相同，payload 的 `src` 区分引擎：`stream-hud-ocr` / `stream-hud-td`，模组侧按玩家名只认最新值。

## 安装

1. 安装 Tampermonkey（或 Violentmonkey）；
2. 把 `stream-hud-ocr-textdetector.user.js`（推荐）和/或 `stream-hud-ocr.user.js` 拖入浏览器窗口，或在 Tampermonkey 面板「添加新脚本」中粘贴保存；
3. 打开直播页面（B 站直播 / Twitch 等，见脚本头部 `@match`，可自行增删）。

## 使用步骤

1. 打开直播页，脚本自动启动，左下角出现状态浮窗；
2. **设置玩家名**：Tampermonkey 菜单 →「设置玩家名…」（首次运行也会弹窗询问）——这条流对应哪位玩家；
3. **标定 HUD 区域**：`Alt+C` 或浮窗上的「标定」按钮 → 在视频画面上拖拽框选坐标文字区域 → 自动保存。
   区域按视频宽高的**比例**存储，主播换分辨率也不会失效；
4. 看浮窗逐项确认：裁剪预览 → OCR 原文 → 解析坐标 → 推送状态；
   浮窗**标题栏可拖拽移动**，位置自动记忆；
5. 模组运行且 `useVision` 开启时，浮窗显示「推送：✓」即打通（`CONFIG.playerName` 要与游戏内名一致）。

## 快捷键

| 按键 | 功能 |
| --- | --- |
| `Alt+C` | 标定 HUD 区域 |
| `Alt+O` | 显示 / 隐藏状态浮窗 |
| `Alt+P` | 暂停 / 继续采样 |
| `Alt+S` | 立即推送一次 |

## 配置（脚本顶部 `CONFIG`，Tesseract.js 版）

> TextDetector 版的配置区基本一致，只是没有 `lang` / `oem` / `psm` / `whitelist` / `cdnBase` 这些引擎参数；
> `binarize` / `dilate` 默认关闭（TextDetector 对灰度更宽容），其余字段相同。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `host` / `port` / `endpoint` | `127.0.0.1` / `25585` / `/position` | 模组侧 HTTP 服务地址 |
| `playerName` | 空 | 这条流对应的玩家名，也可运行时通过菜单设置 |
| `heartbeatMs` | `5000` | 坐标无变化时的保活心跳间隔 |
| `changeThreshold` | `1` | 任一坐标变化达到该格数立即推送 |
| `sampleEveryMs` | `1000` | 取帧 + OCR 节奏（1Hz 足够） |
| `medianWindow` | `3` | 中值滤波窗口，防单帧 OCR 误读 |
| `minY` / `maxY` / `maxAbs` | `-64` / `320` / `3000000` | 坐标合理性校验，超出视为误读 |
| `lang` / `oem` | `eng` / `1` | Tesseract 语言与引擎（仅 LSTM） |
| `psm` | `'7'` | 页面分割模式：7 = 单行文本（坐标裁剪正好是一行） |
| `whitelist` | 数字 + 符号 + XYZ | OCR 字符集，收窄可显著降误读 |
| `upscale` | `4` | 裁剪区放大倍数，HUD 小字时调大 |
| `binarize` / `binarizeThreshold` | `true` / `'auto'` | 二值化开关；阈值 `auto` = Otsu 自动，也可填 0-255 固定值 |
| `binarizeInvert` | `true` | 亮字深底反转为黑字白底 |
| `dilate` | `true` | 3×3 膨胀加粗细笔画，救回小数点等细小特征 |
| `cdnBase` | 空 | jsdelivr 慢时换镜像（如 `https://registry.npmmirror.com`） |

## 引擎对比：Tesseract.js vs TextDetector

| 维度 | Tesseract.js 版 | TextDetector 版 |
| --- | --- | --- |
| 外部依赖 | `@require` 从 CDN 拉 ~1–2 MB WASM + 语言包（jsdelivr，可换镜像） | 零下载，Chromium 内置 |
| 浏览器支持 | Chrome / Edge / Firefox / Safari | Chrome / Edge（Shape Detection API） |
| 初始化 | `createWorker` 加载 Worker，首次数秒 | `TextDetector.create()`（新）或 `new TextDetector()`（旧）自动适配，近乎瞬时 |
| 字符白名单 | ✅ `tessedit_char_whitelist` 收窄到数字/符号/XYZ | ❌ 无——0/O、1/l 等误读靠解析器 + 3 帧中值 + 范围校验兜底 |
| 结果形态 | 一整段原始文本 | 多个检测框（`rawValue` + `boundingBox`），脚本按位置排序拼接成一行再进共用解析器 |
| 预处理 | 二值化 + 反转 + 3×3 膨胀更稳（默认开） | 对灰度/自然图更宽容（二值化默认关，可打开对齐） |
| 速度 | ~100–500 ms/帧（WASM CPU） | 通常更快；浮窗显示 `detect()` 实测耗时 |
| 可观测性 | 原始文本 | 检测框数 + 原文 + 耗时，便于定位问题 |
| 可调性 | 参数多（psm / oem / 白名单 / 阈值 / 膨胀） | 参数少，人工干预空间小 |
| 适用场景 | 误读多、非 Chromium 浏览器、背景杂乱的流 | 日常首选：快、零依赖、不碰 CDN |

**选型建议**：TextDetector 版实测效果好（零下载、速度快、杂讯少），**优先启用**；
误读多、背景杂乱或非 Chromium 浏览器时，再切到/并开 Tesseract.js 版并打开其二值化预处理。
两版共享同一标定区域，切换零成本。

## 推送协议（模组侧已实现）

`POST http://127.0.0.1:25585/position`，`Content-Type: text/plain;charset=UTF-8`（避免 CORS 预检）：

```json
{"player": "Steve", "x": 123, "y": 64, "z": -456, "ts": 1733999999999, "src": "stream-hud-ocr"}
```

模组侧（`VisionPositions`，NanoHTTPD）按 `player` 名经 FTB Teams 的 `knownClientPlayers()` 解析 UUID、
记录服务端接收时间戳；超过 `visionTimeoutSeconds`（默认 30 秒）未刷新则丢弃该条目，
回退实体 / FTB Chunks 数据。端口在模组配置 `visionPort` 中修改。
两个引擎脚本协议相同，`src` 字段（`stream-hud-ocr` / `stream-hud-td`）仅用于调试区分——
把模组配置 `logVisionPositions` 设为 `true` 后，日志会显示每条坐标及其来源引擎（脚本每秒推送一次，会持续刷屏，调试完请改回 `false`）。

> **维度说明**：payload 不含维度字段——脚本不方便从直播画面判断主播所在维度，
> 模组侧也不做维度过滤，坐标会原样应用。若这条流对应的玩家在你的其他维度（如下界），
> 定位条仍会显示该圆点，但方位与距离按你当前维度的坐标系解读，可能有偏差。

## 工作流程

```
直播页 <video> → 按标定区域 drawImage 裁剪 → 放大 [+ 二值化/膨胀，按引擎配置]
→ OCR：Tesseract.js（数字白名单，PSM 单行）/ TextDetector（检测框按位置排序拼接）
→ 解析 X/Y/Z（带标签优先；逗号分隔/千位逗号双读法；滑动窗口抗杂数字）   ← 两版共用同一解析器
→ 合理性校验 → 3 帧中值滤波 → 变化阈值 / 心跳判定 → HTTP POST
```

## 常见问题

- **jsdelivr / unpkg 加载慢或失败**：设置 `CONFIG.cdnBase` 为可用镜像；
- **后台标签页 OCR 变慢**：Chrome 对隐藏标签页节流定时器，把直播窗保持可见即可；
- **误读多**（如 `103.0` 读成 `1838`）：默认 Otsu 自动阈值 + 黑字白底反转 + PSM 单行模式已覆盖多数情况；
  还可调大 `upscale`、把 `binarizeThreshold` 改回固定值、收窄 `whitelist`。
  二值化版解析失败时会自动用灰度图回退重试；3 帧中值滤波抗单帧误读；
- **小数点丢失**（如 `411.5` 读成 `4115`）：小数点只有一两个像素，容易被压缩/二值化吃掉。
  脚本会按"当前行的小数位基准"自动还原——同一行里任一数字读出小数点后，丢点的数字把末尾几位当小数部分补回；
  基准只看当前行、不跨行记忆，一次误读的小数点（如逗号被读成 `.`）不会把之后的整数坐标带偏；
  `dilate` 膨胀预处理进一步减少丢失；
- **千位逗号**：`1,234` 这类已自动合并；用逗号分隔三个坐标的 HUD（`位置:-727,65,704`）
  按分隔符解读——无 X/Y/Z 标签时优先按分隔符、有标签时优先按合并，两种读法互为兜底；
- **标签被读成数字**（如"位置"读成 `18`、冒号读成 `-`）：解析器不再盲取前三个数字，
  而是在数字序列里滑动寻找第一组通过范围校验的坐标组合，开头的杂数字不会带偏结果；
- **换直播房间 / SPA 跳转**：视频元素会自动重新定位，区域与玩家名已持久化，无需重新标定；
- **推送一直失败**：阶段二模组服务未启动属正常现象；浮窗会显示失败原因并按 1s→30s 指数退避重试。
- **TextDetector 版浮窗显示「浏览器不支持」**：老版本 Chrome/Edge 或 Firefox/Safari 没有 Shape Detection API，用 Tesseract.js 版即可；
- **TextDetector 版检出框但没有文字**：部分平台只回包围盒不回识别字符，浮窗会显示「检出 N 框但无文字」，切 Tesseract.js 版。

