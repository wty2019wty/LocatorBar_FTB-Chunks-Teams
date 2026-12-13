// ==UserScript==
// @name         Stream HUD OCR (TextDetector) → LocatorBar
// @name:zh-CN   直播 HUD 坐标 OCR（Chrome 原生 TextDetector）→ LocatorBar 定位条
// @namespace    com.locatorbar.ftb_teams
// @version      0.1.1
// @description  Shape Detection API 版：用 Chrome/Edge 原生 TextDetector 从直播画面的 HUD 坐标文字里 OCR 出 X/Y/Z，实时推送给 LocatorBar 模组（定位条第三数据源）。与 Tesseract.js 版同协议、同解析器，可并存对比。
// @author       wty2019wty
// @license      MIT
// @updateURL    https://9981000.xyz/LocatorBar_FTB-Chunks-Teams/browser/stream-hud-ocr-textdetector.user.js
// @downloadURL  https://9981000.xyz/LocatorBar_FTB-Chunks-Teams/browser/stream-hud-ocr-textdetector.user.js
// @match        *://live.bilibili.com/*
// @match        *://www.twitch.tv/*
// @match        *://localhost/*
// @match        *://127.0.0.1/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 配置区 —— 按需修改
   * 与 Tesseract.js 版（stream-hud-ocr.user.js）保持同一套推送协议、
   * 坐标解析器与中值滤波，只替换 OCR 引擎，便于同流对比。
   * ============================================================ */
  const CONFIG = {
    /** 推送目标：LocatorBar 模组侧 HTTP 服务（阶段二实现；之前推送失败属正常现象） */
    host: '127.0.0.1',
    port: 25585,
    endpoint: '/position',

    /** 这条流对应哪位玩家（与 Tesseract.js 版共享存储；模组按玩家名解析 UUID） */
    playerName: '',

    /** 坐标无变化时的保活心跳间隔（毫秒） */
    heartbeatMs: 5000,
    /** 任一坐标变化达到该格数立即推送 */
    changeThreshold: 1,
    /** 取帧 + OCR 的节奏（毫秒）；坐标变化慢，1Hz 足够 */
    sampleEveryMs: 1000,
    /** 中值滤波窗口：防单帧 OCR 误读（3 = 取三帧中值） */
    medianWindow: 3,
    /** 合理性校验：Y 轴范围与水平坐标绝对值上限 */
    minY: -64,
    maxY: 320,
    maxAbs: 3000000,

    /** 裁剪区放大倍数：与 Tesseract.js 版保持一致，保证对比公平 */
    upscale: 4,
    /** 二值化：TextDetector 对灰度/自然图更宽容，默认关闭；
     *  背景杂乱读不稳时可打开，对齐 Tesseract 版的预处理管线 */
    binarize: false,
    /** 二值化阈值：'auto' = Otsu 自动；数字（0-255）= 固定阈值 */
    binarizeThreshold: 'auto',
    /** 二值化反转：亮字深底 → 黑字白底 */
    binarizeInvert: true,
    /** 3×3 膨胀：加粗笔画，救回小数点等细小特征（默认关，TextDetector 一般不需要） */
    dilate: false,
  };

  /* ============================================================
   * 存储与工具
   * shocr.*    —— 与 Tesseract.js 版共享：HUD 标定区域、玩家名
   * shocrtd.*  —— 本脚本独有：浮窗显隐、拖拽位置等 UI 状态
   * ============================================================ */
  const NS_SHARED = 'shocr.';
  const NS_OWN = 'shocrtd.';

  function readKey(ns, key, fallback) {
    try {
      const raw = typeof GM_getValue !== 'undefined'
        ? GM_getValue(ns + key, null)
        : localStorage.getItem(ns + key);
      if (raw == null) return fallback;
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (err) {
      return fallback;
    }
  }

  function writeKey(ns, key, value) {
    try {
      const raw = JSON.stringify(value);
      if (typeof GM_setValue !== 'undefined') GM_setValue(ns + key, raw);
      else localStorage.setItem(ns + key, raw);
    } catch (err) {
      /* 忽略存储失败 */
    }
  }

  const sharedGet = (key, fallback) => readKey(NS_SHARED, key, fallback);
  const sharedSet = (key, value) => writeKey(NS_SHARED, key, value);
  const ownGet = (key, fallback) => readKey(NS_OWN, key, fallback);
  const ownSet = (key, value) => writeKey(NS_OWN, key, value);

  function log(...args) {
    console.log('%c[StreamOCR·TD]', 'color:#00ACC1;font-weight:600', ...args);
  }

  const now = () => Date.now();
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ============================================================
   * 运行状态
   * ============================================================ */
  const state = {
    video: null,                   // 缓存的视频元素
    region: sharedGet('region', null), // HUD 区域（视频宽高的分数坐标），与 Tesseract 版共享
    regionKey: '',                 // 区域序列化快照，用于侦测另一脚本的重新标定
    tdPhase: 'idle',               // idle | loading | ready | failed | unsupported
    tdFlavor: '',                  // 实际生效的 API：'create()' 或 'constructor'
    detector: null,                // TextDetector 实例
    busy: false,                   // detect 进行中标记
    paused: false,
    calibrating: false,
    samples: [],                   // 中值滤波缓冲
    decimals: 0,                   // 学到的小数位数（小数点还原的全行基准）
    lastText: '',                  // 最近一次 OCR 原文（检测框按位置拼接）
    lastBoxes: 0,                  // 最近一次检测到的文本框数量
    lastDetectMs: 0,               // 最近一次 detect() 耗时（毫秒）
    lastParsed: null,              // 最近一次解析结果
    lastSent: null,                // 最近一次成功推送的坐标
    lastSentAt: 0,
    nextPushAt: 0,                 // 推送失败后的退避截止时间
    fails: 0,
    postOk: null,                  // null = 尚未推送过；true/false = 最近一次结果
    lastError: '',
    lastCrop: null,                // 最近一次裁剪画布（供浮窗预览）
  };

  let detectorPromise = null;

  /* ============================================================
   * 视频定位：页面上可能有多个 <video>，选正在播放且面积最大的
   * ============================================================ */
  function getVideo() {
    const cached = state.video;
    if (cached && cached.isConnected && cached.readyState >= 1 && cached.videoWidth > 0) {
      return cached;
    }
    const candidates = Array.from(document.querySelectorAll('video'))
      .filter((v) => v.videoWidth > 0);
    if (!candidates.length) {
      state.video = null;
      return null;
    }
    // 正在播放的优先级最高，其次按面积排序（避开广告/预览小窗）
    const score = (v) => (v.paused ? 0 : 1) * 1e9 + v.videoWidth * v.videoHeight;
    candidates.sort((a, b) => score(b) - score(a));
    state.video = candidates[0];
    return state.video;
  }

  /* ============================================================
   * HUD 区域解析：region 存的是视频宽高的分数，分辨率变化也不失效
   * ============================================================ */
  const DEFAULT_REGION = { x: 0.01, y: 0.02, w: 0.34, h: 0.09 };

  function resolveRegion(video) {
    const r = state.region || DEFAULT_REGION;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const sx = clamp(Math.round(r.x * vw), 0, Math.max(0, vw - 1));
    const sy = clamp(Math.round(r.y * vh), 0, Math.max(0, vh - 1));
    const sw = Math.max(8, Math.min(Math.round(r.w * vw), vw - sx));
    const sh = Math.max(6, Math.min(Math.round(r.h * vh), vh - sy));
    return { sx, sy, sw, sh };
  }

  /** 每次 tick 同步共享存储：另一脚本（Tesseract 版）重新标定后这里自动跟上 */
  function syncShared() {
    const r = sharedGet('region', null);
    const key = r ? JSON.stringify(r) : 'null';
    if (key !== state.regionKey) {
      state.region = r;
      state.regionKey = key;
    }
  }

  /* ============================================================
   * 取帧与预处理：drawImage 裁剪 + 放大（二值化/膨胀默认关，可选）
   * ============================================================ */
  function grabCrop(video, applyBinarize) {
    const rect = resolveRegion(video);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, rect.sw * CONFIG.upscale);
    canvas.height = Math.max(1, rect.sh * CONFIG.upscale);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh,
      0, 0, canvas.width, canvas.height);
    const doBinarize = applyBinarize === undefined ? CONFIG.binarize : applyBinarize;
    if (doBinarize) {
      binarize(canvas, CONFIG.binarizeThreshold);
      if (CONFIG.dilate) dilate(canvas);
    }
    return canvas;
  }

  function binarize(canvas, threshold) {
    const th = (threshold === 'auto' || threshold == null)
      ? otsuThreshold(canvas)
      : threshold;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      let v = lum >= th ? 255 : 0;
      // 亮字深底 → 黑字白底
      if (CONFIG.binarizeInvert) v = 255 - v;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(img, 0, 0);
  }

  /** Otsu 自动阈值：类间方差最大处取前景/背景分界，适配不同直播流与光照 */
  function otsuThreshold(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const n = canvas.width * canvas.height;
    const hist = new Array(256).fill(0);
    for (let i = 0; i < d.length; i += 4) {
      hist[Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])]++;
    }
    let total = 0;
    for (let t = 0; t < 256; t++) total += t * hist[t];
    let sumB = 0;
    let wB = 0;
    let bestVar = -1;
    let bestT = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = n - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const diff = sumB / wB - (total - sumB) / wF;
      const variance = wB * wF * diff * diff;
      if (variance > bestVar) {
        bestVar = variance;
        bestT = t;
      }
    }
    return bestT;
  }

  /** 3×3 膨胀：把黑色笔画向外扩一圈，救回只有一两个像素的小数点与细笔画 */
  function dilate(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const src = new Uint8ClampedArray(img.data);
    const d = img.data;
    const w = canvas.width;
    const h = canvas.height;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (src[i] === 0) continue; // 已是黑色笔画
        let hit = false;
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            if (src[(ny * w + nx) * 4] === 0) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          d[i] = d[i + 1] = d[i + 2] = 0;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  /* ============================================================
   * TextDetector 引擎：新旧 API 双路径自适应
   *   新 —— TextDetector.create()（异步工厂，近期 Chromium）
   *   旧 —— new TextDetector()（同步构造，Chrome 83+）
   * detect() 的输入两者都接受 canvas（CanvasImageSource）。
   * ============================================================ */
  function findTextDetector() {
    if (typeof TextDetector !== 'undefined' && TextDetector) return TextDetector;
    try {
      if (window.TextDetector) return window.TextDetector;
    } catch (err) { /* 忽略 */ }
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow.TextDetector) {
        return unsafeWindow.TextDetector;
      }
    } catch (err) { /* 忽略 */ }
    return null;
  }

  async function ensureDetector() {
    if (state.detector) return state.detector;
    if (state.tdPhase === 'failed' || state.tdPhase === 'unsupported') return null;
    if (detectorPromise) return detectorPromise;

    state.tdPhase = 'loading';
    detectorPromise = (async () => {
      const TD = findTextDetector();
      if (!TD) throw new Error('页面未暴露 TextDetector（需 Chrome/Edge）');
      let instance;
      if (typeof TD.create === 'function') {
        instance = await TD.create();
        state.tdFlavor = 'create()';
      } else {
        instance = new TD();
        state.tdFlavor = 'constructor';
      }
      log('TextDetector 就绪（' + state.tdFlavor + '）');
      return instance;
    })().then((instance) => {
      state.detector = instance;
      state.tdPhase = 'ready';
      return instance;
    }).catch((err) => {
      state.tdPhase = 'failed';
      state.lastError = String((err && err.message) || err);
      log('TextDetector 初始化失败:', state.lastError);
      return null;
    });
    return detectorPromise;
  }

  /**
   * 调 detect() 并把结果归一化为 [{text, box}]。
   * 新旧 API 的文本字段分别可能叫 rawValue / text，这里都做兜底。
   * 检测框按位置排序（先上后下、先左后右）拼接成一行文本，
   * 交给与 Tesseract 版共用的解析器。
   */
  async function detectText(canvas) {
    const results = await state.detector.detect(canvas);
    const items = [];
    for (const d of results || []) {
      const raw = d.rawValue != null ? d.rawValue : (d.text != null ? d.text : '');
      const text = String(raw).trim();
      if (text) items.push({ text: text, box: d.boundingBox || null });
    }
    items.sort((a, b) => {
      const ay = a.box ? a.box.y : 0;
      const by = b.box ? b.box.y : 0;
      const ah = a.box ? a.box.height : 0;
      const bh = b.box ? b.box.height : 0;
      // 垂直方向错开超过半个字高视为不同行 → 按 y 排；否则同一行 → 按 x 排
      if (Math.abs(ay - by) > Math.max(ah, bh) / 2) return ay - by;
      return (a.box ? a.box.x : 0) - (b.box ? b.box.x : 0);
    });
    return items;
  }

  /* ============================================================
   * 坐标解析：与 Tesseract.js 版逐字一致
   * 带标签优先（X: 123 Y: 64 Z: -456），否则取有符号整数。
   * 逗号有两种读法：坐标分隔符（"位置:-727,65,704"）或千位/小数逗号
   * （"1,234"、"411,5"）。无 X/Y/Z 标签时先按分隔符读，有标签时先按
   * 合并读（千位逗号更可能藏在数字内部），两种读法互为兜底。
   * 数字序列用滑动窗口找连续三元组：OCR 把标签误读成数字（如"位置"
   * →"18"、":"→"-"）时，第一组不合法就顺延，直到通过范围校验。
   * ============================================================ */
  function parseCoords(raw) {
    if (!raw) return null;
    const norm = raw
      .replace(/[，、；;]/g, ' ')
      .replace(/：/g, ':')
      .replace(/[–—~]/g, '-');

    const merged = norm.replace(/(\d)\s*,\s*(\d)/g, '$1$2').replace(/\s+/g, ' ');
    const separated = norm.replace(/,/g, ' ').replace(/\s+/g, ' ');

    const hasLabel = ['x', 'y', 'z'].some((label) =>
      new RegExp(label + '\\s*:?\\s*-?\\d', 'i').test(norm));

    const order = hasLabel ? [merged, separated] : [separated, merged];
    for (const t of order) {
      const parsed = parseOne(t);
      if (parsed) return parsed;
    }
    return null;
  }

  /** 对单一读法做解析：标签优先 → 小数点还原 → 滑动窗口取合法三元组 */
  function parseOne(t) {
    // —— 小数点还原 ——
    // 小数点只有一两个像素，容易被压缩/二值化吃掉。同一行里只要有一个轴读出了
    // 小数点，就把小数位数记为整行的基准；丢了小数点的轴把末尾 d 位当小数部分
    // 补回去（"4115" → "411.5"，"1348" → "134.8"）。
    const labeledToken = (label) => {
      const m = t.match(new RegExp(label + '\\s*:?\\s*(-?\\d+(?:\\.\\d+)?)', 'i'));
      return m ? m[1] : null;
    };
    const decimalsOf = (s) => (s && s.indexOf('.') >= 0 ? s.split('.')[1].length : 0);

    const tx = labeledToken('x');
    const ty = labeledToken('y');
    const tz = labeledToken('z');
    let d = Math.max(decimalsOf(tx), decimalsOf(ty), decimalsOf(tz));
    if (d === 0) {
      // 无标签行：行内任一数字带小数点也作为整行基准（"4115 64.8 -70.4" → 411.5）
      const anyDot = t.match(/\d+\.\d+/);
      if (anyDot) d = decimalsOf(anyDot[0]);
    }
    if (d > 0) state.decimals = d;
    else if (state.decimals > 0) d = state.decimals;

    const restore = (s) => {
      if (!s || s.indexOf('.') >= 0 || d <= 0) return s;
      if (s.replace('-', '').length <= d) return s; // 位数不够拆，原样保留
      return s.slice(0, s.length - d) + '.' + s.slice(s.length - d);
    };

    // 方块级精度：向下取整（Minecraft 方块坐标惯例）
    const toInt = (s) => (s ? Math.floor(parseFloat(s)) : null);

    // 合理性校验：Y 轴范围与水平坐标绝对值上限
    const valid = (c) => Math.abs(c.x) <= CONFIG.maxAbs && Math.abs(c.z) <= CONFIG.maxAbs &&
      c.y >= CONFIG.minY && c.y <= CONFIG.maxY;

    let x = toInt(restore(tx));
    let y = toInt(restore(ty));
    let z = toInt(restore(tz));
    if (x !== null && y !== null && z !== null) {
      const labeled = { x: x, y: y, z: z };
      return valid(labeled) ? labeled : null;
    }

    const nums = (t.match(/-?\d+(?:\.\d+)?/g) || []).map((s) => toInt(restore(s)));
    for (let i = 0; i + 2 < nums.length; i++) {
      const cand = { x: nums[i], y: nums[i + 1], z: nums[i + 2] };
      if (valid(cand)) return cand;
    }
    return null;
  }

  /* ============================================================
   * 中值滤波 + 变化阈值 + 心跳（与 Tesseract.js 版一致）
   * ============================================================ */
  function medianFilter(coords) {
    const buf = state.samples;
    buf.push(coords);
    while (buf.length > CONFIG.medianWindow) buf.shift();
    if (buf.length < CONFIG.medianWindow) return null;
    const medAxis = (axis) => {
      const arr = buf.map((s) => s[axis]).sort((a, b) => a - b);
      return arr[Math.floor(arr.length / 2)];
    };
    return { x: medAxis('x'), y: medAxis('y'), z: medAxis('z') };
  }

  function shouldSendNow(med) {
    if (!state.lastSent) return true;
    const delta = Math.max(
      Math.abs(med.x - state.lastSent.x),
      Math.abs(med.y - state.lastSent.y),
      Math.abs(med.z - state.lastSent.z)
    );
    return delta >= CONFIG.changeThreshold || now() - state.lastSentAt >= CONFIG.heartbeatMs;
  }

  /* ============================================================
   * HTTP 推送：与 Tesseract.js 版同协议，src 字段区分引擎
   * ============================================================ */
  async function pushPosition(coords) {
    const player = playerName();
    if (!player) {
      state.lastError = '未设置玩家名';
      refreshBadge();
      return;
    }
    const payload = {
      player: player,
      x: coords.x,
      y: coords.y,
      z: coords.z,
      ts: now(),
      src: 'stream-hud-td',
    };
    const url = 'http://' + CONFIG.host + ':' + CONFIG.port + CONFIG.endpoint;
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        keepalive: true,
      });
      const body = await res.text().catch(() => '');
      if (!res.ok) throw new Error('HTTP ' + res.status + (body ? ' ' + body : ''));
      state.fails = 0;
      state.lastSent = coords;
      state.lastSentAt = now();
      state.nextPushAt = 0;
      state.postOk = true;
      log('已推送', payload);
    } catch (err) {
      state.fails += 1;
      state.postOk = false;
      state.lastError = String((err && err.message) || err);
      // 指数退避：1s、2s、4s……上限 30s
      state.nextPushAt = now() + Math.min(30000, 1000 * Math.pow(2, Math.min(state.fails, 5)));
      log('推送失败（第 ' + state.fails + ' 次）:', state.lastError);
    }
  }

  function playerName() {
    return sharedGet('player', '') || CONFIG.playerName || '';
  }

  /* ============================================================
   * 状态浮窗（与 Tesseract 版并存：独立 id / 独立 CSS / 独立可见性）
   * ============================================================ */
  let badgeEl = null;
  let previewEl = null;

  function ensureBadge() {
    if (badgeEl) return;
    badgeEl = document.createElement('div');
    badgeEl.id = 'shocrtd-badge';
    badgeEl.innerHTML =
      '<div class="shocr-head">' +
      '  <span class="shocr-dot" data-role="dot"></span>' +
      '  <span>StreamOCR·TD</span>' +
      '  <span class="shocr-spacer"></span>' +
      '  <button type="button" data-act="cal">标定</button>' +
      '  <button type="button" data-act="toggle">隐藏</button>' +
      '</div>' +
      '<canvas class="shocr-preview" data-role="preview"></canvas>' +
      '<div class="shocr-line" data-role="status"></div>' +
      '<div class="shocr-line" data-role="region"></div>' +
      '<div class="shocr-line" data-role="ocr"></div>' +
      '<div class="shocr-line" data-role="coord"></div>' +
      '<div class="shocr-line" data-role="post"></div>';
    document.body.appendChild(badgeEl);

    badgeEl.addEventListener('click', (e) => {
      const act = e.target && e.target.dataset ? e.target.dataset.act : null;
      if (act === 'cal') startCalibration();
      else if (act === 'toggle') setBadgeVisible(false);
    });

    enableBadgeDrag();
    restoreBadgePos();
    previewEl = badgeEl.querySelector('[data-role="preview"]');
    refreshBadge();
  }

  /** 拖拽标题栏移动浮窗；位置持久化，下次打开仍在原处 */
  function enableBadgeDrag() {
    const head = badgeEl.querySelector('.shocr-head');
    head.title = '拖动可移动浮窗';
    let dragging = false;
    let offX = 0;
    let offY = 0;

    head.addEventListener('pointerdown', (e) => {
      if (e.target.tagName === 'BUTTON') return; // 按钮不触发拖动
      const r = badgeEl.getBoundingClientRect();
      // 首次拖动：从默认的 left/bottom 定位切换为 left/top 定位
      badgeEl.style.left = r.left + 'px';
      badgeEl.style.top = r.top + 'px';
      badgeEl.style.bottom = 'auto';
      offX = e.clientX - r.left;
      offY = e.clientY - r.top;
      dragging = true;
      head.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const x = clamp(e.clientX - offX, 0, Math.max(0, window.innerWidth - badgeEl.offsetWidth));
      const y = clamp(e.clientY - offY, 0, Math.max(0, window.innerHeight - badgeEl.offsetHeight));
      badgeEl.style.left = x + 'px';
      badgeEl.style.top = y + 'px';
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      ownSet('badgePos', {
        x: parseFloat(badgeEl.style.left) || 0,
        y: parseFloat(badgeEl.style.top) || 0,
      });
    };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
  }

  function restoreBadgePos() {
    const p = ownGet('badgePos', null);
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return;
    badgeEl.style.left = p.x + 'px';
    badgeEl.style.top = p.y + 'px';
    badgeEl.style.bottom = 'auto';
  }

  function setBadgeVisible(visible) {
    if (!badgeEl) return;
    badgeEl.style.display = visible ? '' : 'none';
    ownSet('badgeVisible', visible);
  }

  function refreshBadge() {
    if (!badgeEl) return;
    const q = (role) => badgeEl.querySelector('[data-role="' + role + '"]');

    // 状态点与状态行
    const dot = q('dot');
    let statusText;
    if (state.paused) {
      dot.className = 'shocr-dot paused';
      statusText = '已暂停（Alt+P 继续）';
    } else if (state.tdPhase === 'unsupported') {
      dot.className = 'shocr-dot err';
      statusText = '浏览器不支持 TextDetector（需 Chrome/Edge）';
    } else if (state.tdPhase === 'loading') {
      dot.className = 'shocr-dot';
      statusText = 'TextDetector 初始化中…';
    } else if (state.tdPhase === 'failed') {
      dot.className = 'shocr-dot err';
      statusText = 'TextDetector 不可用';
    } else {
      dot.className = 'shocr-dot';
      statusText = '运行中 · ' + (state.tdFlavor || 'TextDetector') +
        ' · 每 ' + (CONFIG.sampleEveryMs / 1000) + 's 采样一次';
    }
    q('status').textContent = statusText;

    // 区域信息（与 Tesseract 版共享标定）
    q('region').textContent = state.region
      ? '区域：已标定/共享 (' + fmtFrac(state.region) + ')'
      : '区域：默认兜底，建议 Alt+C 标定';

    // OCR 原文 + 检测框数与耗时（对比两引擎的核心观测点）
    let ocrText;
    if (state.lastBoxes > 0 && !state.lastText) {
      ocrText = 'OCR：检出 ' + state.lastBoxes + ' 框但无文字（该平台只回包围盒？）';
    } else {
      const text = state.lastText || '（暂无）';
      ocrText = 'OCR：' + (text.length > 40 ? text.slice(0, 40) + '…' : text);
      if (state.lastBoxes) ocrText += '（' + state.lastBoxes + ' 框 · ' + state.lastDetectMs + 'ms）';
    }
    q('ocr').textContent = ocrText;

    // 解析结果
    const parsed = state.lastParsed || state.lastSent;
    q('coord').textContent = parsed
      ? '坐标：(' + parsed.x + ', ' + parsed.y + ', ' + parsed.z + ')'
      : '坐标：未解析出';

    // 推送状态
    const post = q('post');
    if (state.postOk === null) {
      post.textContent = '推送：' + (state.lastSent ? '已推送' : '尚未推送');
      post.className = 'shocr-line';
    } else if (state.postOk) {
      const ago = Math.max(0, Math.round((now() - state.lastSentAt) / 1000));
      post.textContent = '推送：✓ ' + playerName() + ' · ' + ago + 's 前';
      post.className = 'shocr-line ok';
    } else {
      const hint = /failed to fetch/i.test(state.lastError) ? '（模组服务未启动？）' : '';
      post.textContent = '推送：✗ ' + state.lastError + hint;
      post.className = 'shocr-line bad';
    }

    drawPreview();
  }

  function fmtFrac(r) {
    return (r.x * 100).toFixed(1) + '%, ' + (r.y * 100).toFixed(1) + '%, ' +
      (r.w * 100).toFixed(1) + '% × ' + (r.h * 100).toFixed(1) + '%';
  }

  function drawPreview() {
    if (!previewEl || !state.lastCrop || badgeEl.style.display === 'none') return;
    const src = state.lastCrop;
    const scale = Math.min(1, 240 / src.width);
    previewEl.width = Math.max(1, Math.round(src.width * scale));
    previewEl.height = Math.max(1, Math.round(src.height * scale));
    const ctx = previewEl.getContext('2d');
    ctx.clearRect(0, 0, previewEl.width, previewEl.height);
    ctx.drawImage(src, 0, 0, previewEl.width, previewEl.height);
  }

  /* ============================================================
   * 标定覆盖层：在视频上拖拽框选坐标文字区域
   * 结果写入共享存储 —— 两个引擎脚本同时生效
   * ============================================================ */
  function startCalibration() {
    const v = getVideo();
    if (!v) {
      log('标定失败：页面上没找到视频元素');
      return;
    }
    if (state.calibrating) return;
    state.calibrating = true;

    const overlay = document.createElement('div');
    overlay.id = 'shocrtd-cal';
    overlay.innerHTML = '<div class="shocr-cal-hint">拖拽框选坐标文字区域 · Esc 取消</div>';
    const sel = document.createElement('div');
    sel.className = 'shocr-cal-sel';
    overlay.appendChild(sel);
    document.body.appendChild(overlay);

    const placeOverlay = () => {
      const vr = v.getBoundingClientRect();
      overlay.style.left = vr.left + 'px';
      overlay.style.top = vr.top + 'px';
      overlay.style.width = vr.width + 'px';
      overlay.style.height = vr.height + 'px';
    };
    placeOverlay();

    let dragging = false;
    let startPt = null;

    const onPointerDown = (e) => {
      dragging = true;
      startPt = { x: e.clientX, y: e.clientY };
      sel.style.display = 'block';
      sel.style.left = (e.clientX - overlay.offsetLeft) + 'px';
      sel.style.top = (e.clientY - overlay.offsetTop) + 'px';
      sel.style.width = '0px';
      sel.style.height = '0px';
      e.preventDefault();
    };
    const onPointerMove = (e) => {
      if (!dragging) return;
      const x = Math.min(startPt.x, e.clientX);
      const y = Math.min(startPt.y, e.clientY);
      sel.style.left = (x - overlay.offsetLeft) + 'px';
      sel.style.top = (y - overlay.offsetTop) + 'px';
      sel.style.width = Math.abs(e.clientX - startPt.x) + 'px';
      sel.style.height = Math.abs(e.clientY - startPt.y) + 'px';
      e.preventDefault();
    };
    const onPointerUp = (e) => {
      if (!dragging) return;
      dragging = false;
      const vr = v.getBoundingClientRect();
      const x0 = clamp((Math.min(startPt.x, e.clientX) - vr.left) / vr.width, 0, 1);
      const x1 = clamp((Math.max(startPt.x, e.clientX) - vr.left) / vr.width, 0, 1);
      const y0 = clamp((Math.min(startPt.y, e.clientY) - vr.top) / vr.height, 0, 1);
      const y1 = clamp((Math.max(startPt.y, e.clientY) - vr.top) / vr.height, 0, 1);
      const region = {
        x: x0,
        y: y0,
        w: Math.max(x1 - x0, 0.02),
        h: Math.max(y1 - y0, 0.015),
      };
      state.region = region;
      state.regionKey = JSON.stringify(region);
      sharedSet('region', region); // 写共享存储：Tesseract 版刷新后同样生效
      log('HUD 区域已保存（共享）', region);
      stopCalibration();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') stopCalibration();
    };

    overlay.addEventListener('pointerdown', onPointerDown);
    overlay.addEventListener('pointermove', onPointerMove);
    overlay.addEventListener('pointerup', onPointerUp);
    overlay.addEventListener('pointercancel', () => { dragging = false; });
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', placeOverlay);

    function stopCalibration() {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', placeOverlay);
      state.calibrating = false;
      refreshBadge();
    }
  }

  /* ============================================================
   * 样式注入（GM_addStyle 优先，纯脚本环境兜底）
   * ============================================================ */
  function injectCss() {
    const css = [
      '#shocrtd-badge{position:fixed;left:8px;bottom:8px;z-index:2147483646;min-width:220px;max-width:300px;',
      'background:rgba(15,18,22,.88);color:#e8eaed;border:1px solid rgba(255,255,255,.18);border-radius:8px;',
      'padding:8px 10px;font:12px/1.55 Consolas,"Microsoft YaHei",monospace;box-shadow:0 4px 16px rgba(0,0,0,.4);}',
      '#shocrtd-badge .shocr-head{display:flex;align-items:center;gap:6px;margin-bottom:6px;font-weight:600;',
      'cursor:move;user-select:none;-webkit-user-select:none;touch-action:none;}',
      '#shocrtd-badge .shocr-spacer{flex:1;}',
      '#shocrtd-badge .shocr-dot{width:8px;height:8px;border-radius:50%;background:#00ACC1;flex:none;}',
      '#shocrtd-badge .shocr-dot.paused{background:#FDD835;}',
      '#shocrtd-badge .shocr-dot.err{background:#E53935;}',
      '#shocrtd-badge button{background:rgba(255,255,255,.12);color:#e8eaed;border:none;border-radius:4px;',
      'padding:2px 8px;font-size:11px;font-family:inherit;cursor:pointer;}',
      '#shocrtd-badge button:hover{background:rgba(255,255,255,.22);}',
      '#shocrtd-badge .shocr-preview{display:block;width:100%;height:auto;margin:4px 0;',
      'border:1px solid rgba(255,255,255,.2);border-radius:4px;background:#000;image-rendering:pixelated;}',
      '#shocrtd-badge .shocr-line{color:#bdc1c6;word-break:break-all;}',
      '#shocrtd-badge .shocr-line.ok{color:#9CCC65;}',
      '#shocrtd-badge .shocr-line.bad{color:#EF5350;}',
      '#shocrtd-cal{position:fixed;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.3);touch-action:none;}',
      '#shocrtd-cal .shocr-cal-hint{position:absolute;left:50%;top:8px;transform:translateX(-50%);color:#fff;',
      'background:rgba(0,0,0,.6);padding:2px 10px;border-radius:4px;font:12px/1.6 "Microsoft YaHei",sans-serif;',
      'white-space:nowrap;pointer-events:none;}',
      '#shocrtd-cal .shocr-cal-sel{position:absolute;display:none;border:2px solid #00ACC1;',
      'background:rgba(0,172,193,.15);pointer-events:none;}',
    ].join('\n');
    if (typeof GM_addStyle !== 'undefined') {
      try {
        GM_addStyle(css);
        return;
      } catch (err) { /* 落到兜底 */ }
    }
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  /* ============================================================
   * 菜单命令
   * ============================================================ */
  function registerMenus() {
    const cmd = (label, fn) => {
      if (typeof GM_registerMenuCommand === 'undefined') return;
      try {
        GM_registerMenuCommand(label, fn);
      } catch (err) { /* 忽略 */ }
    };
    cmd('TD：设置玩家名…', () => promptPlayer(false));
    cmd('TD：标定 HUD 区域', startCalibration);
    cmd('TD：暂停 / 继续采样', togglePause);
    cmd('TD：立即推送一次', forcePush);
    cmd('TD：推送测试坐标 (0, 64, 0)', pushTest);
    cmd('TD：显示 / 隐藏状态浮窗', () => setBadgeVisible(!badgeVisible()));
    cmd('TD：重载 TextDetector', reloadDetector);
  }

  function badgeVisible() {
    return !!badgeEl && badgeEl.style.display !== 'none';
  }

  function promptPlayer(firstRun) {
    const cur = playerName();
    const name = window.prompt(
      (firstRun ? '首次运行：' : '') +
      '这条直播流对应哪位玩家？（与 Tesseract 版共享；模组按玩家名解析 UUID）',
      cur || ''
    );
    if (name !== null) {
      const trimmed = name.trim();
      if (trimmed) {
        sharedSet('player', trimmed);
        log('玩家名已设置（共享）:', trimmed);
      }
      refreshBadge();
    }
  }

  function togglePause() {
    state.paused = !state.paused;
    log(state.paused ? '采样已暂停' : '采样已继续');
    refreshBadge();
  }

  function forcePush() {
    const target = state.lastParsed || state.lastSent;
    if (!target) {
      log('暂无可推送的坐标');
      return;
    }
    state.nextPushAt = 0;
    pushPosition(target);
  }

  function pushTest() {
    pushPosition({ x: 0, y: 64, z: 0 });
  }

  function reloadDetector() {
    state.detector = null;
    state.tdPhase = 'idle';
    state.tdFlavor = '';
    detectorPromise = null;
    ensureDetector();
  }

  /* ============================================================
   * 主循环：取帧 → detect → 拼接解析 → 中值滤波 → 变化阈值/心跳 → 推送
   * ============================================================ */
  let ticking = false;

  async function recognizeOnce(video) {
    if (state.busy) return;
    state.busy = true;
    try {
      const crop = grabCrop(video);
      state.lastCrop = crop;
      const t0 = performance.now();
      const items = await detectText(crop);
      state.lastDetectMs = Math.round(performance.now() - t0);
      state.lastBoxes = items.length;

      let text = items.map((i) => i.text).join(' ');
      let parsed = parseCoords(text);
      if (!parsed && CONFIG.binarize) {
        // 二值化版没解析出 → 灰度回退重试（与 Tesseract.js 版同一策略）
        const gray = grabCrop(video, false);
        const items2 = await detectText(gray);
        const text2 = items2.map((i) => i.text).join(' ');
        const parsed2 = parseCoords(text2);
        if (parsed2) {
          state.lastCrop = gray;
          state.lastBoxes = items2.length;
          text = text2;
          parsed = parsed2;
        }
      }
      state.lastText = text;
      state.lastParsed = parsed;
      if (parsed) {
        const med = medianFilter(parsed);
        if (med && now() >= state.nextPushAt && shouldSendNow(med)) {
          await pushPosition(med);
        }
      }
    } catch (err) {
      log('recognize 异常:', err);
      state.lastError = String((err && err.message) || err);
    } finally {
      state.busy = false;
    }
  }

  async function tick() {
    if (state.paused || ticking) return;
    ticking = true;
    try {
      syncShared();
      const v = getVideo();
      if (!v) {
        refreshBadge();
        return;
      }
      const detector = await ensureDetector();
      if (detector) await recognizeOnce(v);
      refreshBadge();
    } catch (err) {
      log('tick 异常:', err);
    } finally {
      ticking = false;
    }
  }

  /* ============================================================
   * 启动
   * ============================================================ */
  function init() {
    injectCss();
    ensureBadge();
    registerMenus();
    syncShared();

    // 恢复浮窗可见性；首次运行引导设置玩家名（玩家名与 Tesseract 版共享）
    if (ownGet('badgeVisible', true) === false) setBadgeVisible(false);
    if (!ownGet('askedPlayer', false)) {
      ownSet('askedPlayer', true);
      if (!playerName()) window.setTimeout(() => promptPlayer(true), 1200);
    }

    window.setInterval(tick, CONFIG.sampleEveryMs);

    log('脚本已启动（TextDetector 版）。Alt+C 标定区域 · Alt+O 浮窗开关 · Alt+P 暂停 · Alt+S 立即推送');
    log('标定区域与玩家名同 Tesseract.js 版共享（shocr.region / shocr.player）；推送协议相同，src 为 stream-hud-td');
  }

  // 快捷键（capture 阶段，避免被播放器吞掉）
  // 注意：两个引擎脚本同时安装时，同一快捷键会各自生效一次
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    switch (e.code) {
      case 'KeyO': setBadgeVisible(!badgeVisible()); break;
      case 'KeyC': startCalibration(); break;
      case 'KeyP': togglePause(); break;
      case 'KeyS': forcePush(); break;
      default: break;
    }
  }, true);

  // 控制台调试入口
  window.StreamOcrTD = {
    config: CONFIG,
    state: state,
    calibrate: startCalibration,
    pause: togglePause,
    forcePush: forcePush,
    pushTest: pushTest,
    setPlayer: () => promptPlayer(false),
  };

  init();
})();
