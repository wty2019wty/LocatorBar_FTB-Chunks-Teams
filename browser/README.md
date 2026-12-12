# 直播 HUD 坐标 OCR（浏览器侧，阶段一）

定位条第三数据源的**阶段一**：Tampermonkey 用户脚本。
从队友直播画面的 HUD 坐标文字里 OCR 出 X/Y/Z，经 HTTP 实时推送给 LocatorBar 模组，
弥补实体追踪与 FTB Chunks 都覆盖不到的玩家。

模组侧接收端（`HttpServer` + `VisionPositions`）是阶段二的内容，本脚本可先行独立运行与调试。

## 文件

| 文件 | 说明 |
| --- | --- |
| `stream-hud-ocr.user.js` | 用户脚本本体（Tampermonkey / Violentmonkey） |

## 安装

1. 安装 Tampermonkey（或 Violentmonkey）；
2. 把 `stream-hud-ocr.user.js` 拖入浏览器窗口，或在 Tampermonkey 面板「添加新脚本」中粘贴保存；
3. 打开直播页面（B 站直播 / Twitch 等，见脚本头部 `@match`，可自行增删）。

## 使用步骤

1. 打开直播页，脚本自动启动，左下角出现状态浮窗；
2. **设置玩家名**：Tampermonkey 菜单 →「设置玩家名…」（首次运行也会弹窗询问）——这条流对应哪位玩家；
3. **标定 HUD 区域**：`Alt+C` 或浮窗上的「标定」按钮 → 在视频画面上拖拽框选坐标文字区域 → 自动保存。
   区域按视频宽高的**比例**存储，主播换分辨率也不会失效；
4. 看浮窗逐项确认：裁剪预览 → OCR 原文 → 解析坐标 → 推送状态；
   浮窗**标题栏可拖拽移动**，位置自动记忆；
5. 阶段二模组接入后，浮窗显示「推送：✓」即打通。

## 快捷键

| 按键 | 功能 |
| --- | --- |
| `Alt+C` | 标定 HUD 区域 |
| `Alt+O` | 显示 / 隐藏状态浮窗 |
| `Alt+P` | 暂停 / 继续采样 |
| `Alt+S` | 立即推送一次 |

## 配置（脚本顶部 `CONFIG`）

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

## 推送协议（阶段二模组侧实现）

`POST http://127.0.0.1:25585/position`，`Content-Type: text/plain;charset=UTF-8`（避免 CORS 预检）：

```json
{"player": "Steve", "x": 123, "y": 64, "z": -456, "ts": 1733999999999, "src": "stream-hud-ocr"}
```

模组侧应按 `player` 名解析 UUID、记录接收时间戳；超过 `visionTimeoutSeconds` 未更新则丢弃该来源，
回退实体 / FTB Chunks 数据。

## 工作流程

```
直播页 <video> → 按标定区域 drawImage 裁剪 → 放大 + 二值化
→ Tesseract.js（数字白名单，PSM 单行）→ 解析 X/Y/Z（带标签优先，其次前三个有符号整数）
→ 合理性校验 → 3 帧中值滤波 → 变化阈值 / 心跳判定 → HTTP POST
```

## 常见问题

- **jsdelivr / unpkg 加载慢或失败**：设置 `CONFIG.cdnBase` 为可用镜像；
- **后台标签页 OCR 变慢**：Chrome 对隐藏标签页节流定时器，把直播窗保持可见即可；
- **误读多**（如 `103.0` 读成 `1838`）：默认 Otsu 自动阈值 + 黑字白底反转 + PSM 单行模式已覆盖多数情况；
  还可调大 `upscale`、把 `binarizeThreshold` 改回固定值、收窄 `whitelist`。
  二值化版解析失败时会自动用灰度图回退重试；3 帧中值滤波抗单帧误读；
- **小数点丢失**（如 `411.5` 读成 `4115`）：小数点只有一两个像素，容易被压缩/二值化吃掉。
  脚本会按"整行小数位基准"自动还原——任一轴读出小数点后，丢点的数字把末尾几位当小数部分补回；
  `dilate` 膨胀预处理进一步减少丢失；
- **千位逗号**：`1,234` 这类已自动合并；用逗号分隔三个坐标的 HUD 也能解析；
- **换直播房间 / SPA 跳转**：视频元素会自动重新定位，区域与玩家名已持久化，无需重新标定；
- **推送一直失败**：阶段二模组服务未启动属正常现象；浮窗会显示失败原因并按 1s→30s 指数退避重试。

## 路线图

- [x] 阶段一：浏览器脚本（本目录）
- [ ] 阶段二：模组接入 —— `VisionPositions`（JDK 内置 `HttpServer`）+ `ClientTeamPositions` 第三数据源 + `ClientConfig` 配置项
- [ ] 阶段三：联调打磨 —— 多流绑定、超时回退实测、README 汇总