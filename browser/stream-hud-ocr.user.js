// ==UserScript==
// @name         Stream HUD OCR → LocatorBar
// @name:zh-CN   直播 HUD 坐标 OCR → LocatorBar 定位条
// @namespace    com.locatorbar.ftb_teams
// @version      0.3.1
// @description  从直播画面的 HUD 坐标文字里 OCR 出 X/Y/Z，实时推送给 LocatorBar 模组（定位条第三数据源）
// @author       wty2019wty
// @license      MIT
// @updateURL    https://9981000.xyz/LocatorBar_FTB-Chunks-Teams/browser/stream-hud-ocr.user.js
// @downloadURL  https://9981000.xyz/LocatorBar_FTB-Chunks-Teams/browser/stream-hud-ocr.user.js
// @match        *://live.bilibili.com/*
// @match        *://www.twitch.tv/*
// @match        *://localhost/*
// @match        *://127.0.0.1/*
// @require      https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js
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
   * ============================================================ */
  const CONFIG = {
    /** 推送目标：LocatorBar 模组侧 HTTP 服务（阶段二实现；之前推送失败属正常现象） */
    host: '127.0.0.1',
    port: 25585,
    endpoint: '/position',

    /** 这条流对应哪位玩家（留空则首次运行弹窗询问；模组按玩家名解析 UUID） */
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

    /** OCR 语言与引擎（oem 1 = 仅 LSTM） */
    lang: 'eng',
    oem: 1,
    /** 页面分割模式：'7' = 单行文本（坐标裁剪正好是一行），误读多时可试 '13' */
    psm: '7',
    /** OCR 字符集：只保留数字、符号与 XYZ 标签，大幅降低误读 */
    whitelist: '0123456789.:-+ xyzXY ',
    /** 裁剪区放大倍数：HUD 小字时调大更稳 */
    upscale: 4,
    /** 二值化预处理：'auto' = Otsu 自动阈值；数字（0-255）= 固定阈值 */
    binarize: true,
    binarizeThreshold: 'auto',
    /** 二值化反转：亮字深底 → 黑字白底（Tesseract 对黑字白底更稳） */
    binarizeInvert: true,
    /** 3×3 膨胀：加粗细笔画——小数点只有一两个像素，压缩/二值化后容易丢 */
    dilate: true,

    /** 备用 CDN：jsdelivr 慢时改为如 https://registry.npmmirror.com（影响主库兜底注入） */
    cdnBase: '',
  };

  /* ============================================================
   * 存储与工具
   * ============================================================ */
  const NS = 'shocr.';

  const store = {
    get(key, fallback) {
      try {
        const raw = typeof GM_getValue !== 'undefined'
          ? GM_getValue(NS + key, null)
          : localStorage.getItem(NS + key);
        if (raw == null) return fallback;
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (err) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        const raw = JSON.stringify(value);
        if (typeof GM_setValue !== 'undefined') GM_setValue(NS + key, raw);
        else localStorage.setItem(NS + key, raw);
      } catch (err) {
        /* 忽略存储失败 */
      }
    },
  };

  function log(...args) {
    console.log('%c[StreamOCR]', 'color:#7CB342;font-weight:600', ...args);
  }

  const now = () => Date.now();
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ============================================================
   * 运行状态
   * ============================================================ */
  const state = {
    video: null,                   // 缓存的视频元素
    region: store.get('region', null), // HUD 区域（视频宽高的分数坐标），null = 未标定
    ocrPhase: 'idle',              // idle | loading | ready | failed
    paused: false,
    calibrating: false,
    worker: null,
    workerBusy: false,
    samples: [],                   // 中值滤波缓冲
    decimals: 0,                   // 学到的小数位数（小数点还原的全行基准）
    lastText: '',                  // 最近一次 OCR 原文
    lastParsed: null,              // 最近一次解析结果
    lastSent: null,                // 最近一次成功推送的坐标
    lastSentAt: 0,
    nextPushAt: 0,                 // 推送失败后的退避截止时间
    fails: 0,
    postOk: null,                  // null = 尚未推送过；true/false = 最近一次结果
    lastError: '',
    lastCrop: null,                // 最近一次裁剪画布（供浮窗预览）
  };

  let workerPromise = null;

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

  /* ============================================================
   * 取帧与预处理：drawImage 裁剪 + 放大 + 二值化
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
   * Tesseract.js：懒加载 worker，数字白名单 + 词间空格保留
   * ============================================================ */
  function findTesseract() {
    if (typeof Tesseract !== 'undefined' && Tesseract) return Tesseract;
    try {
      if (window.Tesseract) return window.Tesseract;
    } catch (err) { /* 忽略 */ }
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow.Tesseract) {
        return unsafeWindow.Tesseract;
      }
    } catch (err) { /* 忽略 */ }
    return null;
  }

  /** 非 Tampermonkey 环境（本地 HTML 面板/控制台）的兜底加载 */
  function loadTesseractScript() {
    const direct = findTesseract();
    if (direct) return Promise.resolve(direct);
    if (!CONFIG.cdnBase) return Promise.resolve(null);
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = CONFIG.cdnBase + '/tesseract.js@5/dist/tesseract.min.js';
      s.onload = () => resolve(findTesseract());
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    });
  }

  async function ensureWorker() {
    if (state.worker) return state.worker;
    if (state.ocrPhase === 'failed') return null;
    if (workerPromise) return workerPromise;

    state.ocrPhase = 'loading';
    workerPromise = ensureWorkerCore()
      .then((w) => {
        state.worker = w;
        state.ocrPhase = 'ready';
        log('Tesseract worker 就绪');
        return w;
      })
      .catch((err) => {
        state.ocrPhase = 'failed';
        state.lastError = String((err && err.message) || err);
        log('OCR 初始化失败:', state.lastError);
        return null;
      });
    return workerPromise;
  }

  async function ensureWorkerCore() {
    const T = await loadTesseractScript();
    if (!T) throw new Error('Tesseract.js 未加载（检查 @require 网络，或设置 CONFIG.cdnBase）');
    const worker = await T.createWorker(CONFIG.lang, CONFIG.oem, {
      logger: (m) => {
        if (m.status !== 'recognizing text') {
          log('Tesseract', m.status, Math.round((m.progress || 0) * 100) + '%');
        }
      },
    });
    const params = {
      tessedit_char_whitelist: CONFIG.whitelist,
      preserve_interword_spaces: '1',
    };
    try {
      await worker.setParameters(Object.assign({}, params, {
        tessedit_pageseg_mode: CONFIG.psm,
      }));
    } catch (err) {
      // 个别版本不接受 pageseg 参数 → 退回基础参数
      await worker.setParameters(params);
    }
    return worker;
  }

  /* ============================================================
   * 坐标解析：带标签优先（X: 123 Y: 64 Z: -456），否则取有符号整数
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
   * 中值滤波 + 变化阈值 + 心跳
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
   * HTTP 推送：text/plain 避免 CORS 预检；失败指数退避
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
      src: 'stream-hud-ocr',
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
    return store.get('player', '') || CONFIG.playerName || '';
  }

  /* ============================================================
   * 状态浮窗
   * ============================================================ */
  let badgeEl = null;
  let previewEl = null;

  function ensureBadge() {
    if (badgeEl) return;
    badgeEl = document.createElement('div');
    badgeEl.id = 'shocr-badge';
    badgeEl.innerHTML =
      '<div class="shocr-head">' +
      '  <span class="shocr-dot" data-role="dot"></span>' +
      '  <span>StreamOCR</span>' +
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
      store.set('badgePos', {
        x: parseFloat(badgeEl.style.left) || 0,
        y: parseFloat(badgeEl.style.top) || 0,
      });
    };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
  }

  function restoreBadgePos() {
    const p = store.get('badgePos', null);
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return;
    badgeEl.style.left = p.x + 'px';
    badgeEl.style.top = p.y + 'px';
    badgeEl.style.bottom = 'auto';
  }

  function setBadgeVisible(visible) {
    if (!badgeEl) return;
    badgeEl.style.display = visible ? '' : 'none';
    store.set('badgeVisible', visible);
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
    } else if (state.ocrPhase === 'loading') {
      dot.className = 'shocr-dot';
      statusText = 'OCR 初始化中…';
    } else if (state.ocrPhase === 'failed') {
      dot.className = 'shocr-dot err';
      statusText = 'OCR 不可用';
    } else {
      dot.className = 'shocr-dot';
      statusText = '运行中 · 每 ' + (CONFIG.sampleEveryMs / 1000) + 's 采样一次';
    }
    q('status').textContent = statusText;

    // 区域信息
    q('region').textContent = state.region
      ? '区域：已标定 (' + fmtFrac(state.region) + ')'
      : '区域：默认兜底，建议 Alt+C 标定';

    // OCR 原文
    const text = state.lastText || '（暂无）';
    q('ocr').textContent = 'OCR：' + (text.length > 48 ? text.slice(0, 48) + '…' : text);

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
    overlay.id = 'shocr-cal';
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
      store.set('region', region);
      log('HUD 区域已保存', region);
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
      '#shocr-badge{position:fixed;left:8px;bottom:8px;z-index:2147483646;min-width:220px;max-width:300px;',
      'background:rgba(15,18,22,.88);color:#e8eaed;border:1px solid rgba(255,255,255,.18);border-radius:8px;',
      'padding:8px 10px;font:12px/1.55 Consolas,"Microsoft YaHei",monospace;box-shadow:0 4px 16px rgba(0,0,0,.4);}',
      '#shocr-badge .shocr-head{display:flex;align-items:center;gap:6px;margin-bottom:6px;font-weight:600;',
      'cursor:move;user-select:none;-webkit-user-select:none;touch-action:none;}',
      '#shocr-badge .shocr-spacer{flex:1;}',
      '#shocr-badge .shocr-dot{width:8px;height:8px;border-radius:50%;background:#7CB342;flex:none;}',
      '#shocr-badge .shocr-dot.paused{background:#FDD835;}',
      '#shocr-badge .shocr-dot.err{background:#E53935;}',
      '#shocr-badge button{background:rgba(255,255,255,.12);color:#e8eaed;border:none;border-radius:4px;',
      'padding:2px 8px;font-size:11px;font-family:inherit;cursor:pointer;}',
      '#shocr-badge button:hover{background:rgba(255,255,255,.22);}',
      '#shocr-badge .shocr-preview{display:block;width:100%;height:auto;margin:4px 0;',
      'border:1px solid rgba(255,255,255,.2);border-radius:4px;background:#000;image-rendering:pixelated;}',
      '#shocr-badge .shocr-line{color:#bdc1c6;word-break:break-all;}',
      '#shocr-badge .shocr-line.ok{color:#9CCC65;}',
      '#shocr-badge .shocr-line.bad{color:#EF5350;}',
      '#shocr-cal{position:fixed;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.3);touch-action:none;}',
      '#shocr-cal .shocr-cal-hint{position:absolute;left:50%;top:8px;transform:translateX(-50%);color:#fff;',
      'background:rgba(0,0,0,.6);padding:2px 10px;border-radius:4px;font:12px/1.6 "Microsoft YaHei",sans-serif;',
      'white-space:nowrap;pointer-events:none;}',
      '#shocr-cal .shocr-cal-sel{position:absolute;display:none;border:2px solid #00ACC1;',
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
    cmd('设置玩家名…', () => promptPlayer(false));
    cmd('标定 HUD 区域', startCalibration);
    cmd('暂停 / 继续采样', togglePause);
    cmd('立即推送一次', forcePush);
    cmd('推送测试坐标 (0, 64, 0)', pushTest);
    cmd('显示 / 隐藏状态浮窗', () => setBadgeVisible(!badgeVisible()));
    cmd('重载 Tesseract', reloadTesseract);
  }

  function badgeVisible() {
    return !!badgeEl && badgeEl.style.display !== 'none';
  }

  function promptPlayer(firstRun) {
    const cur = playerName();
    const name = window.prompt(
      (firstRun ? '首次运行：' : '') +
      '这条直播流对应哪位玩家？（模组按玩家名解析 UUID）',
      cur || ''
    );
    if (name !== null) {
      const trimmed = name.trim();
      if (trimmed) {
        store.set('player', trimmed);
        log('玩家名已设置:', trimmed);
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

  function reloadTesseract() {
    if (state.worker) state.worker.terminate().catch(() => {});
    state.worker = null;
    state.ocrPhase = 'idle';
    workerPromise = null;
    ensureWorker();
  }

  /* ============================================================
   * 主循环：取帧 → OCR → 解析 → 中值滤波 → 变化阈值/心跳 → 推送
   * ============================================================ */
  let ticking = false;

  async function recognizeText(worker, canvas) {
    const result = await worker.recognize(canvas);
    return ((result.data && result.data.text) || '').trim();
  }

  async function recognizeOnce(worker, video) {
    if (state.workerBusy) return;
    state.workerBusy = true;
    try {
      const crop = grabCrop(video, true);
      state.lastCrop = crop;
      let text = await recognizeText(worker, crop);
      let parsed = parseCoords(text);
      if (!parsed) {
        // 二值化版没解析出 → 灰度回退重试（二值化有时会破坏细笔画）
        const gray = grabCrop(video, false);
        const text2 = await recognizeText(worker, gray);
        const parsed2 = parseCoords(text2);
        if (parsed2) {
          state.lastCrop = gray;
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
      state.workerBusy = false;
    }
  }

  async function tick() {
    if (state.paused || ticking) return;
    ticking = true;
    try {
      const v = getVideo();
      if (!v) {
        refreshBadge();
        return;
      }
      const worker = await ensureWorker();
      if (worker) await recognizeOnce(worker, v);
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

    // 恢复浮窗可见性；首次运行引导设置玩家名
    if (store.get('badgeVisible', true) === false) setBadgeVisible(false);
    if (!store.get('askedPlayer', false)) {
      store.set('askedPlayer', true);
      if (!playerName()) window.setTimeout(() => promptPlayer(true), 1200);
    }

    window.setInterval(tick, CONFIG.sampleEveryMs);

    log('脚本已启动。Alt+C 标定区域 · Alt+O 浮窗开关 · Alt+P 暂停 · Alt+S 立即推送');
    log('提示：模组侧 HTTP 服务是阶段二的内容，在此之前推送失败属正常现象');
  }

  // 快捷键（capture 阶段，避免被播放器吞掉）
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
  window.StreamOCR = {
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