// ==UserScript==
// @name         Bangumi 目录批量一键整理（状态/标签/评分）
// @namespace    https://bgm.tv/
// @version      1.2.8
// @description  在目录/收藏列表上方工具条提供「一键整理已选项」：批量点选/勾选、一键看过/玩过/读过/听过、在看/在玩切换，支持追加/覆盖/移除标签、评分、短评，支持慢速串行与小并发加速两种模式。
// @author       ListenToAether
// @license      MIT
// @homepageURL  https://github.com/ListenToAether/bangumi-batch-organizer
// @supportURL   https://github.com/ListenToAether/bangumi-batch-organizer/issues
// @updateURL    https://raw.githubusercontent.com/ListenToAether/bangumi-batch-organizer/main/bangumi-batch-organizer.user.js
// @downloadURL  https://raw.githubusercontent.com/ListenToAether/bangumi-batch-organizer/main/bangumi-batch-organizer.user.js
// @match        *://bgm.tv/*
// @match        *://*.bgm.tv/*
// @match        *://bangumi.tv/*
// @match        *://*.bangumi.tv/*
// @match        *://chii.in/*
// @match        *://*.chii.in/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // 防止油猴与超合金重复加载
  if (window.__BGM_BATCH_ORGANIZER_LOADED__) return;
  window.__BGM_BATCH_ORGANIZER_LOADED__ = true;

  /* ========================= 常量与映射 ========================= */

  const NS = 'bgm-bo';
  const STORE_KEY = 'bgmBatchOrganizer.settings.v1';
  const TAGS_DISPLAY_ROWS = 4; // 常用标签 / 我的标签区最多显示的行数

  // Bangumi 收藏状态：1=想 2=已完成 3=进行中 4=搁置 5=抛弃
  const STATUS = {
    wish: 1,
    collect: 2,
    do: 3,
    on_hold: 4,
    dropped: 5,
  };

  // 条目类型（subject type id -> 短键、中文名、动词）
  // 1=书籍 2=动画 3=音乐 4=游戏 6=三次元
  const SUBJECT_TYPES = {
    1: { key: 'book', name: '书籍', verb: '读' },
    2: { key: 'anime', name: '动画', verb: '看' },
    3: { key: 'music', name: '音乐', verb: '听' },
    4: { key: 'game', name: '游戏', verb: '玩' },
    6: { key: 'real', name: '三次元', verb: '看' },
  };

  const PATH_TYPE_MAP = {
    book: 'book', anime: 'anime', music: 'music', game: 'game', real: 'real',
  };

  // 根据条目类型与状态 ID 给出中文状态文案
  function statusLabel(statusId, typeId, verbPref) {
    const id = Number(statusId);
    if (id === 4) return '搁置';
    if (id === 5) return '抛弃';
    let verb = '看';
    const t = SUBJECT_TYPES[typeId];
    if (verbPref && verbPref !== 'auto') {
      verb = verbPref; // 用户指定统一动词
    } else if (t) {
      verb = t.verb;
    }
    if (id === 1) return '想' + verb;
    if (id === 2) return verb + '过';
    if (id === 3) return '在' + verb;
    return '';
  }

  function typeBadgeText(typeId) {
    return SUBJECT_TYPES[typeId] ? SUBJECT_TYPES[typeId].name : '条目';
  }

  /* ========================= 工具函数 ========================= */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  // 解析用户输入的标签：支持空格、中英文逗号、顿号、分号、换行分隔
  // Bangumi 标签内不能含空格，且标签不区分大小写（去重按小写比较，保留首次拼写）
  function parseTagInput(str) {
    if (!str) return [];
    const parts = String(str).split(/[\s,，、;；]+/).map((s) => s.trim()).filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const t of parts) {
      const low = t.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        out.push(t);
      }
    }
    return out;
  }

  function parseOldTags(str) {
    return parseTagInput(str);
  }

  // 合并标签模式：append=追加保留原有 / overwrite=覆盖 / remove=移除指定
  function mergeTags(oldTagStr, mode, inputStr) {
    const oldArr = parseOldTags(oldTagStr);
    const inArr = parseTagInput(inputStr);
    if (mode === 'overwrite') return inArr.join(' ');
    if (mode === 'remove') {
      const rmSet = new Set(inArr.map((t) => t.toLowerCase()));
      return oldArr.filter((t) => !rmSet.has(t.toLowerCase())).join(' ');
    }
    // 默认 append
    const existSet = new Set(oldArr.map((t) => t.toLowerCase()));
    const merged = oldArr.slice();
    for (const t of inArr) {
      const low = t.toLowerCase();
      if (!existSet.has(low)) {
        existSet.add(low);
        merged.push(t);
      }
    }
    return merged.join(' ');
  }

  function getFormhash() {
    const input = document.querySelector('input[name="formhash"]');
    if (input && input.value) return input.value;
    const logout = document.querySelector('a.logout, a[href*="/logout/"]');
    if (logout) {
      const m = logout.getAttribute('href').match(/\/logout\/([A-Za-z0-9]+)/);
      if (m) return m[1];
    }
    return '';
  }

  function isLoggedIn() {
    return !!(document.querySelector('a.logout, a[href*="/logout/"]') ||
      document.querySelector('#dock a[href*="/user/"], #badgeUserPanel a[href*="/user/"]'));
  }

  function getCurrentUsername() {
    const a = document.querySelector('#badgeUserPanel a[href*="/user/"], #headerNeue2 .idBadgerNeue a.avatar, #dock a[href*="/user/"]');
    if (!a) return '';
    const m = (a.getAttribute('href') || '').match(/\/user\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /* ========================= 设置持久化 ========================= */

  const DEFAULT_SETTINGS = {
    intervalMs: 600,
    execMode: 'serial',      // serial（慢速串行·最安全） | parallel（小并发加速）
    concurrency: 3,          // 小并发模式下的同时执行数（2–5）
    verbPref: 'auto',        // auto | 看 | 玩 | 读 | 听（按钮与提示的显示文案偏好）
    checkboxesEnabled: true, // 是否在页面条目上显示勾选框
    progressComplete: false, // 标为看/玩过等时是否补完章节进度
    lastTagsText: '',        // 记忆上次输入过的标签文本，方便复用
    lastDefaultStatusForTag: '1', // 仅改标签且遇到未收藏条目时的默认收藏状态
  };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const obj = JSON.parse(raw);
      return { ...DEFAULT_SETTINGS, ...(obj && typeof obj === 'object' ? obj : {}) };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(settings));
    } catch (_) { /* 隐私模式或配额满时静默忽略 */ }
  }

  const settings = loadSettings();

  /* ========================= 页面识别与条目提取 ========================= */

  function isIndexPage() {
    return /^\/index\/\d+/.test(location.pathname) || /^\/list\/\d+\/?$/.test(location.pathname);
  }

  function isCollectionListPage() {
    return /^\/(anime|book|game|music|real)\/list\/[^/]+/.test(location.pathname);
  }

  function isSupportedListPage() {
    return isIndexPage() || isCollectionListPage();
  }

  // 获取当前页面默认条目类型（收藏列表页路径可推断；混合目录则为 null）
  function getPageDefaultTypeId() {
    const m = location.pathname.match(/^\/(anime|book|game|music|real)\//);
    if (m) {
      const k = PATH_TYPE_MAP[m[1]];
      const found = Object.keys(SUBJECT_TYPES).find((id) => SUBJECT_TYPES[id].key === k);
      if (found) return Number(found);
    }
    // 目录页可根据 #indexCatBox 的当前选中分类（cat=1/2/3/4/6）辅助判断
    const catParam = new URLSearchParams(location.search).get('cat');
    if (catParam && SUBJECT_TYPES[Number(catParam)]) return Number(catParam);
    return null;
  }

  function getItemElements(root) {
    const scope = root || document;
    let list = scope.querySelector('#browserItemList');
    let candidates = [];
    if (list) {
      candidates = Array.from(list.querySelectorAll(':scope > li, :scope > div.item, :scope > .item'));
      if (!candidates.length) candidates = Array.from(list.children);
    }
    if (!candidates.length) {
      candidates = Array.from(scope.querySelectorAll('#columnSubjectBrowserA li.item[id^="item_"], ul.browserList > li.item, ul.browserCrtList > li'));
    }
    return candidates;
  }

  // 从单个条目 DOM 中提取信息（只收录 /subject/{id} 条目，排除角色/人物/章节/话题）
  function extractItem(el, pageDefaultTypeId) {
    if (!el || el.nodeType !== 1) return null;

    // 找标题链接：优先 h3 内的 a.l，其次 a.l，再次 h3 a
    const titleLink =
      el.querySelector('h3 a.l[href]') ||
      el.querySelector('h3 a[href*="/subject/"]') ||
      el.querySelector('a.l[href]') ||
      el.querySelector('h3 a[href]');

    if (!titleLink) return null;
    const href = titleLink.getAttribute('href') || '';
    const subMatch = href.match(/\/subject\/(\d+)/);
    if (!subMatch) {
      // 标题不是条目（可能是 /ep/ 章节、/character/ 角色、/person/ 人物、/blog/ 日志、话题）
      // 若是目录的网格/精简模式，标题可能使用无斜杠形式，再做一次严格兜底：
      return null;
    }
    const subjectId = subMatch[1];

    let title = (titleLink.textContent || '').trim() || ('条目 #' + subjectId);

    // 判断条目类型：subject_type_X 图标最准确（1=书 2=动画 3=音乐 4=游戏 6=三次元）
    let typeId = null;
    const typeIcon = el.querySelector('.ico_subject_type, [class*="subject_type_"]');
    if (typeIcon) {
      const tm = (typeIcon.className || '').match(/subject_type_(\d+)/);
      if (tm && SUBJECT_TYPES[Number(tm[1])]) typeId = Number(tm[1]);
    }
    if (!typeId) {
      // 尝试找指向 /anime/xxx 等分类链接
      const catLink = el.querySelector('a[href^="/anime/"], a[href^="/book/"], a[href^="/music/"], a[href^="/game/"], a[href^="/real/"]');
      if (catLink) {
        const cm = catLink.getAttribute('href').match(/^\/(anime|book|music|game|real)\//);
        if (cm && PATH_TYPE_MAP[cm[1]]) {
          const key = PATH_TYPE_MAP[cm[1]];
          typeId = Number(Object.keys(SUBJECT_TYPES).find((id) => SUBJECT_TYPES[id].key === key));
        }
      }
    }
    if (!typeId) typeId = pageDefaultTypeId || null;

    return {
      id: subjectId,
      title,
      href: '/subject/' + subjectId,
      typeId,
      el,
      relatedId: el.getAttribute('attr-index-related') || '',
    };
  }

  function collectPageItems() {
    const pageType = getPageDefaultTypeId();
    const els = getItemElements();
    const map = new Map();
    for (const el of els) {
      if (el.closest('#' + NS + '-panel-root')) continue;
      const item = extractItem(el, pageType);
      if (item && !map.has(item.id)) {
        // 顺带读取页面可见的当前收藏提示（仅作面板参考）
        item.pageStatusText = readPageStatusText(el);
        map.set(item.id, item);
      }
    }
    return Array.from(map.values());
  }

  function readPageStatusText(el) {
    const valid = /(想看|想读|想听|想玩|看过|读过|听过|玩过|在看|在读|在听|在玩|搁置|抛弃)/;
    const tips = el.querySelectorAll('.collectInfo .tip, .collectControl .tip, .tip_i');
    for (const t of tips) {
      const s = (t.textContent || '').trim().split('|')[0].trim();
      if (s.length <= 8 && valid.test(s) && !/收藏/.test(s)) return s;
    }
    return '';
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    // 祖先 display:none 检测（避免 offsetParent 对 fixed 误判，这里条目都是普通流元素）
    let p = el.parentElement;
    while (p && p !== document.body) {
      if (p.hidden) return false;
      if (window.getComputedStyle(p).display === 'none') return false;
      p = p.parentElement;
    }
    return true;
  }

  /* ========================= 全局运行状态 ========================= */

  // 勾选状态的唯一数据源：Map<subjectId, itemSnapshot>
  const selectedMap = new Map();
  // 页面上全部已识别的条目快照（按 id）
  let pageItemsMap = new Map();
  // Shift 连选锚点（DOM 顺序索引）
  let lastClickedDomIndex = -1;

  // 跨页全选状态（「全选全部」时后台抓取其他分页）
  const SELECT_ALL_CACHE_PREFIX = 'bgmBatchOrganizer.selectAllPages.v1:';
  const SELECT_ALL_CACHE_TTL = 30 * 60 * 1000;
  const selectAllState = { token: 0, running: false, done: 0, total: 0, controllers: new Set(), cache: null };

  // 批量执行状态
  const runner = {
    running: false,
    paused: false,
    stopRequested: false,
    abortControllers: new Set(), // 当前所有进行中的请求控制器（点停止时统一中断）
    rateLimitUntil: 0,           // 触发 429 时的全局冷却截止时间戳，避免并发同时撞限流
    activeTitles: new Set(),     // 正在处理中的条目标题集合（用于并发进度展示）
    total: 0,
    done: 0,
    success: 0,
    failed: 0,
    skipped: 0,
    currentTitle: '',
    lastParams: null,
    statusMap: new Map(), // id -> { state: 'pending'|'ok'|'fail'|'skip', text: string }
  };

  // 可被打断的等待：点「停止」时最多约 100ms 内立即返回，不必干等间隔或退避结束
  async function sleepInterruptible(ms) {
    const end = Date.now() + Math.max(0, Number(ms) || 0);
    while (Date.now() < end) {
      if (runner.stopRequested) return;
      const left = end - Date.now();
      await sleep(Math.min(100, Math.max(20, left)));
    }
  }

  /* ========================= 样式 ========================= */

  function injectStyles() {
    if (document.getElementById(NS + '-styles')) return;
    const style = document.createElement('style');
    style.id = NS + '-styles';
    style.textContent = `
      .${NS}-entry-btn {
        display: inline-flex !important;
        align-items: center;
        gap: 4px;
        margin-left: 8px !important;
        cursor: pointer !important;
        white-space: nowrap;
        vertical-align: middle;
        font-weight: 600;
        border-color: #e06388 !important;
        color: #c93d6b !important;
        background: #fff5f8 !important;
      }
      .${NS}-entry-btn:hover {
        background: #e06388 !important;
        color: #fff !important;
        text-decoration: none !important;
      }
      html[data-theme="dark"] .${NS}-entry-btn {
        background: #3a2530 !important;
        color: #ff9ebb !important;
        border-color: #7a4458 !important;
      }
      html[data-theme="dark"] .${NS}-entry-btn:hover {
        background: #e06388 !important;
        color: #fff !important;
      }
      .${NS}-count-pill {
        display: inline-block;
        min-width: 18px;
        padding: 0 5px;
        border-radius: 9px;
        background: #e06388;
        color: #fff !important;
        font-size: 11px;
        line-height: 16px;
        text-align: center;
      }
      .${NS}-li-cat-item a.${NS}-entry-btn {
        display: inline-block !important;
        margin-left: 0 !important;
      }

      /* 页面条目上的勾选框与批量点击提示 */
      .${NS}-check-label {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        margin-right: 6px;
        vertical-align: middle;
        cursor: pointer;
        user-select: none;
        position: relative;
        z-index: 3;
      }
      .${NS}-check-label.${NS}-check-label-hidden { display: none !important; }
      .${NS}-check-label input[type="checkbox"].${NS}-check {
        width: 15px !important;
        height: 15px !important;
        margin: 0 !important;
        cursor: pointer !important;
        accent-color: #e06388;
      }
      li.${NS}-selected-item > .inner,
      div.${NS}-selected-item > .inner {
        background-color: rgba(224, 99, 136, 0.07);
        border-radius: 4px;
      }
      li.${NS}-selected-item, div.${NS}-selected-item {
        box-shadow: inset 3px 0 0 #e06388;
        border-radius: 4px;
      }
      body.${NS}-click-mode li[id^="item_"]:hover > .inner,
      body.${NS}-click-mode .bgm-bo-clickable-hover {
        outline: 1px dashed rgba(224, 99, 136, 0.7);
        outline-offset: -2px;
        cursor: pointer;
      }
      body.${NS}-click-mode li[id^="item_"] { cursor: pointer; }
      .${NS}-result-badge {
        display: inline-block;
        font-size: 11px;
        padding: 0 5px;
        border-radius: 3px;
        margin-left: 6px;
        vertical-align: middle;
        font-weight: normal;
      }
      .${NS}-result-badge.ok { background: #e6f7e9; color: #1b7a34; }
      .${NS}-result-badge.fail { background: #fde8e8; color: #c62828; }
      .${NS}-result-badge.run { background: #fff4d6; color: #8a5a00; }
      html[data-theme="dark"] .${NS}-result-badge.ok { background: #1d3a25; color: #7ee2a0; }
      html[data-theme="dark"] .${NS}-result-badge.fail { background: #3d2020; color: #ff8a8a; }
      html[data-theme="dark"] .${NS}-result-badge.run { background: #3d3318; color: #ffd166; }

      /* 工具小条（贴在列表上方） */
      .${NS}-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        padding: 7px 10px;
        margin: 8px 0 10px 0;
        border: 1px solid rgba(224, 99, 136, 0.35);
        background: rgba(224, 99, 136, 0.05);
        border-radius: 6px;
        font-size: 12px;
        line-height: 22px;
        clear: both;
      }
      html[data-theme="dark"] .${NS}-toolbar {
        background: rgba(224, 99, 136, 0.1);
        border-color: rgba(224, 99, 136, 0.45);
        color: #ddd;
      }
      .${NS}-toolbar button, .${NS}-toolbar select, .${NS}-toolbar input[type="text"] {
        font-size: 12px;
        padding: 2px 8px;
        border-radius: 4px;
        border: 1px solid #d0d0d0;
        background: #fff;
        color: #333;
        cursor: pointer;
        line-height: 20px;
      }
      html[data-theme="dark"] .${NS}-toolbar button,
      html[data-theme="dark"] .${NS}-toolbar select,
      html[data-theme="dark"] .${NS}-toolbar input[type="text"] {
        background: #2c2d2f;
        color: #eee;
        border-color: #555;
      }
      .${NS}-toolbar button:hover { border-color: #e06388; color: #e06388; }
      .${NS}-toolbar .${NS}-primary-tool {
        background: #e06388 !important;
        color: #fff !important;
        border-color: #e06388 !important;
        font-weight: bold;
      }

      /* 面板与悬浮窗 */
      #${NS}-panel-root, #${NS}-mini-bubble, #${NS}-toast-box {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        color: #2b2b2b;
      }
      #${NS}-shade {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.38);
        z-index: 99990;
      }
      .${NS}-modal {
        position: fixed;
        top: 48px;
        left: 50%;
        transform: translateX(-50%);
        width: 780px;
        max-width: calc(100vw - 24px);
        max-height: calc(100vh - 72px);
        background: #ffffff;
        border-radius: 10px;
        box-shadow: 0 12px 42px rgba(0, 0, 0, 0.28);
        z-index: 99991;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        border: 1px solid rgba(0, 0, 0, 0.08);
      }
      .${NS}-modal.${NS}-dragging { user-select: none; }
      .${NS}-m-header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 11px 16px;
        background: linear-gradient(90deg, #e06388, #ef8b7d);
        color: #fff;
        cursor: move;
        user-select: none;
        flex-shrink: 0;
      }
      .${NS}-m-header h3 { margin: 0; font-size: 15px; color: #fff; flex: 1; font-weight: 600; }
      .${NS}-m-header button {
        border: none; background: rgba(255,255,255,0.2); color: #fff;
        width: 26px; height: 26px; border-radius: 5px; cursor: pointer; font-size: 14px; line-height: 1;
      }
      .${NS}-m-header button:hover { background: rgba(255,255,255,0.35); }
      .${NS}-m-body {
        padding: 12px 16px;
        overflow-y: auto;
        flex: 1;
      }
      .${NS}-sec {
        border: 1px solid #ececec;
        border-radius: 8px;
        padding: 10px 12px;
        margin-bottom: 10px;
        background: #fcfcfd;
      }
      .${NS}-sec-title {
        font-weight: 600;
        font-size: 13px;
        margin-bottom: 8px;
        color: #c93d6b;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .${NS}-sec-title small { font-weight: normal; color: #888; font-size: 11px; }
      .${NS}-status-grid {
        display: grid;
        grid-template-columns: repeat(5, 1fr);
        gap: 8px;
      }
      .${NS}-st-btn {
        border: 1px solid #e06388;
        background: #fff;
        color: #c93d6b;
        border-radius: 6px;
        padding: 9px 4px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        transition: all .15s;
        text-align: center;
      }
      .${NS}-st-btn small { display: block; font-size: 10px; font-weight: normal; color: #999; margin-top: 2px; }
      .${NS}-st-btn:hover { background: #e06388; color: #fff; }
      .${NS}-st-btn:hover small { color: #ffe4ec; }
      .${NS}-st-btn.s-wish { border-color: #5b9bd5; color: #2b6cb0; }
      .${NS}-st-btn.s-wish:hover { background: #5b9bd5; color: #fff; }
      .${NS}-st-btn.s-do { border-color: #43a86c; color: #267347; }
      .${NS}-st-btn.s-do:hover { background: #43a86c; color: #fff; }
      .${NS}-st-btn.s-hold { border-color: #d99b26; color: #9a6a0a; }
      .${NS}-st-btn.s-hold:hover { background: #d99b26; color: #fff; }
      .${NS}-st-btn.s-drop { border-color: #999; color: #666; }
      .${NS}-st-btn.s-drop:hover { background: #888; color: #fff; }

      .${NS}-form-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        margin-bottom: 7px;
      }
      .${NS}-form-row:last-child { margin-bottom: 0; }
      .${NS}-form-row > label.${NS}-lbl { width: 68px; flex-shrink: 0; color: #555; font-weight: 500; }
      .${NS}-form-row select, .${NS}-form-row input[type="text"], .${NS}-form-row input[type="number"], .${NS}-form-row input[type="search"] {
        padding: 5px 8px;
        border: 1px solid #d6d6d6;
        border-radius: 5px;
        background: #fff;
        color: #222;
        font-size: 12px;
        box-sizing: border-box;
      }
      .${NS}-grow { flex: 1; min-width: 120px; }
      .${NS}-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 5px; max-height: ${TAGS_DISPLAY_ROWS * 22 + (TAGS_DISPLAY_ROWS - 1) * 5}px; overflow: hidden; }
      .${NS}-chip {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 22px;
        line-height: 1;
        white-space: nowrap;
        box-sizing: border-box;
        font-size: 11px;
        padding: 1px 8px;
        border-radius: 10px;
        background: #f1f2f4;
        color: #555;
        border: 1px solid #e2e3e5;
        cursor: pointer;
        user-select: none;
      }
      .${NS}-chip:hover, .${NS}-chip.on { background: #ffe3ec; color: #c93d6b; border-color: #e06388; }

      .${NS}-sel-box {
        max-height: 165px;
        overflow-y: auto;
        border: 1px solid #e6e6e6;
        border-radius: 6px;
        background: #fff;
      }
      .${NS}-sel-row {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 5px 8px;
        border-bottom: 1px solid #f2f2f2;
        font-size: 12px;
      }
      .${NS}-sel-row:last-child { border-bottom: none; }
      .${NS}-sel-row a { color: #2563a8; text-decoration: none; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .${NS}-sel-row a:hover { text-decoration: underline; }
      .${NS}-type-tag {
        flex-shrink: 0;
        font-size: 10px;
        padding: 0 5px;
        border-radius: 3px;
        background: #eef3fa;
        color: #4a6fa5;
      }
      .${NS}-row-st { flex-shrink: 0; font-size: 11px; min-width: 60px; text-align: right; }
      .${NS}-row-st.ok { color: #1b7a34; }
      .${NS}-row-st.fail { color: #c62828; }
      .${NS}-row-st.run { color: #b07800; }

      .${NS}-btn {
        padding: 6px 13px;
        border-radius: 6px;
        border: 1px solid #ccc;
        background: #fff;
        color: #333;
        font-size: 12px;
        cursor: pointer;
        font-weight: 500;
      }
      .${NS}-btn:hover { border-color: #e06388; color: #c93d6b; }
      .${NS}-btn.${NS}-main { background: #e06388; border-color: #e06388; color: #fff; font-size: 13px; padding: 7px 18px; }
      .${NS}-btn.${NS}-main:hover { background: #cf4f76; color: #fff; }
      .${NS}-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .${NS}-btn-danger { color: #c62828 !important; border-color: #e5a3a3 !important; }

      .${NS}-prog-wrap {
        height: 10px; background: #eee; border-radius: 5px; overflow: hidden; margin: 8px 0 6px 0;
      }
      .${NS}-prog-bar {
        height: 100%; width: 0%; background: linear-gradient(90deg, #e06388, #6cc28a); transition: width .2s;
      }
      .${NS}-log-box {
        height: 130px; overflow-y: auto; background: #1e1e24; color: #d6d6dc;
        border-radius: 6px; padding: 6px 10px; font-family: Consolas, Menlo, monospace; font-size: 11px; line-height: 1.55;
        margin-top: 6px;
      }
      .${NS}-log-box div { white-space: pre-wrap; word-break: break-all; }
      .${NS}-log-box .l-ok { color: #8be29f; }
      .${NS}-log-box .l-err { color: #ff8f8f; }
      .${NS}-log-box .l-info { color: #8cc8ff; }
      .${NS}-log-box .l-warn { color: #ffd479; }

      html[data-theme="dark"] .${NS}-modal { background: #232427; color: #e2e2e5; border-color: #444; }
      html[data-theme="dark"] .${NS}-sec { background: #2a2b2f; border-color: #3d3e42; }
      html[data-theme="dark"] .${NS}-form-row > label.${NS}-lbl { color: #ccc; }
      html[data-theme="dark"] .${NS}-form-row select,
      html[data-theme="dark"] .${NS}-form-row input[type="text"],
      html[data-theme="dark"] .${NS}-form-row input[type="number"],
      html[data-theme="dark"] .${NS}-form-row input[type="search"] { background: #1d1e21; color: #eee; border-color: #555; }
      html[data-theme="dark"] .${NS}-btn { background: #35363b; color: #eee; border-color: #555; }
      html[data-theme="dark"] .${NS}-btn.${NS}-main { background: #e06388; color: #fff; border-color: #e06388; }
      html[data-theme="dark"] .${NS}-st-btn { background: #2a2b2f; }
      html[data-theme="dark"] .${NS}-sel-box { background: #1e1f22; border-color: #3d3e42; }
      html[data-theme="dark"] .${NS}-sel-row { border-color: #2d2e33; }
      html[data-theme="dark"] .${NS}-sel-row a { color: #8ab4f8; }
      html[data-theme="dark"] .${NS}-type-tag { background: #30384a; color: #a9c3f5; }
      html[data-theme="dark"] .${NS}-chip { background: #38393e; color: #ccc; border-color: #4c4d52; }
      html[data-theme="dark"] .${NS}-prog-wrap { background: #3a3b40; }

      #${NS}-mini-bubble {
        position: fixed; right: 18px; bottom: 80px; z-index: 99989;
        background: #e06388; color: #fff; padding: 8px 14px; border-radius: 20px;
        box-shadow: 0 4px 14px rgba(0,0,0,0.25); cursor: pointer; font-size: 12px; font-weight: 600;
        display: none;
      }
      #${NS}-toast-box {
        position: fixed; top: 18px; left: 50%; transform: translateX(-50%);
        z-index: 100010; display: flex; flex-direction: column; align-items: center; gap: 6px; pointer-events: none;
      }
      .${NS}-toast {
        background: rgba(40,40,48,0.94); color: #fff; padding: 8px 16px; border-radius: 6px;
        font-size: 13px; box-shadow: 0 4px 14px rgba(0,0,0,0.2); max-width: 82vw;
      }
      .${NS}-muted { color: #888; font-size: 11px; }
      .${NS}-inline-sep { margin: 0 4px; color: #ccc; }
    `;
    document.head.appendChild(style);
  }

  /* ========================= Toast ========================= */

  function toast(msg, duration = 2600) {
    let box = document.getElementById(NS + '-toast-box');
    if (!box) {
      box = document.createElement('div');
      box.id = NS + '-toast-box';
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = NS + '-toast';
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .3s';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 320);
    }, duration);
  }

  /* ========================= 入口按钮放置（核心：目录收藏按钮旁边） ========================= */

  function createEntryButton() {
    const btn = document.createElement('a');
    btn.className = 'chiiBtn ' + NS + '-entry-btn';
    btn.href = 'javascript:;';
    btn.id = NS + '-entry';
    btn.title = '批量勾选目录/收藏列表中的番剧、游戏、书籍、音乐，一键修改看过/玩过/在看/在玩状态、添加标签、评分等';
    btn.innerHTML = '批量一键整理 <span class="' + NS + '-count-pill" title="当前已勾选条目数">0</span>';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPanel();
    });
    return btn;
  }

  function isExcludedAncestor(el) {
    return !!el.closest(
      '#headerNeue2, #navNeue2, #dock, #search-bar-toggle, #columnSubjectBrowserB, ' +
      '#browserItemList, .SidePanel, #' + NS + '-panel-root, .' + NS + '-toolbar, #' + NS + '-toolbar'
    );
  }

  // 在目录页头部查找「收藏目录」按钮
  function findCatalogCollectButton() {
    if (!isIndexPage()) return null;
    const nodes = document.querySelectorAll('a, button, input[type="button"], input[type="submit"]');
    let looseMatch = null;

    for (const el of nodes) {
      if (isExcludedAncestor(el)) continue;
      const rawText = (el.textContent || el.value || '').trim();
      const compact = rawText.replace(/\s+/g, '');
      const href = el.getAttribute('href') || '';
      const cls = el.className || '';

      // 排除「收藏的目录」「我的目录」等导航入口
      if (/收藏的目录|我的目录|全部目录|创建目录|添加目录/.test(compact)) continue;

      // 1) 文字精确匹配收藏目录 / 已收藏 / 取消收藏
      if (/^(收藏目录|收藏本目录|已收藏目录|已收藏|取消收藏目录|取消收藏)$/.test(compact)) {
        return el;
      }
      // 2) href 指向目录收藏/取消收藏动作
      if (/\/index\/\d+\/collect/.test(href) || /\/collect\/\d+/.test(href) && /index/.test(href)) {
        return el;
      }
      // 3) class 包含 idx_clt（取消收藏目录类前缀，排除 del 链接已在上方匹配）
      if (/(^|\s)idx_clt/.test(cls)) {
        return el;
      }
      // 4) 在标题下方 flex-center-v 工具区内、href 含 collect 的链接
      if (href.toLowerCase().includes('collect') && el.closest('.flex-center-v, .flex-auto')) {
        looseMatch = el;
      }
    }
    return looseMatch;
  }

  function placeEntryButton() {
    // 按用户要求：不再在顶部「收藏目录」旁或排序栏插入重复的胶囊入口按钮，
    // 只保留列表上方工具条右侧的「一键整理已选项」。若发现残留旧按钮则移除。
    const oldBtn = document.getElementById(NS + '-entry');
    if (oldBtn) oldBtn.remove();
  }

  // 旧版顶部胶囊按钮放置逻辑（已停用，不再调用）
  function legacyPlaceEntryButton() {
    if (!isSupportedListPage()) return;
    let btn = document.getElementById(NS + '-entry');
    if (!btn) btn = createEntryButton();

    if (isIndexPage()) {
      const collectBtn = findCatalogCollectButton();
      if (collectBtn && collectBtn.isConnected) {
        // 紧贴「收藏目录」按钮正后方
        if (btn.previousElementSibling !== collectBtn && btn !== collectBtn) {
          // 若按钮本身是 <li><a> 结构，保持父级结构不破坏布局
          collectBtn.insertAdjacentElement('afterend', btn);
        }
        btn.classList.remove(NS + '-li-cat-item');
        return;
      }

      // 二级兜底：标题下方「xx 人收藏」所在的 flex-center-v 右侧容器（收藏目录按钮的标准父容器）
      const flexRows = document.querySelectorAll('#wrapperNeue .flex-center-v');
      for (const row of flexRows) {
        if (isExcludedAncestor(row)) continue;
        if (row.querySelector('.tip') && /人收藏/.test(row.textContent || '')) {
          const flexAuto = row.querySelector('.flex-auto') || row;
          if (btn.parentElement !== flexAuto) {
            flexAuto.appendChild(btn);
          }
          return;
        }
      }

      // 三级兜底：#indexCatBox 类型标签栏末尾
      const catUl = document.querySelector('#indexCatBox ul.cat');
      if (catUl) {
        if (btn.closest('li.' + NS + '-li-holder')) {
          return;
        }
        const li = document.createElement('li');
        li.className = NS + '-li-holder';
        li.style.listStyle = 'none';
        btn.style.marginLeft = '6px';
        li.appendChild(btn);
        catUl.appendChild(li);
        return;
      }
    }

    // 收藏列表页或通用兜底：放在 #browserTools 内最前面
    const browserTools = document.getElementById('browserTools');
    if (browserTools) {
      if (btn.parentElement !== browserTools) {
        btn.style.marginLeft = '0';
        btn.style.marginRight = '8px';
        browserTools.insertBefore(btn, browserTools.firstChild);
      }
    } else {
      // 极端兜底：悬浮固定按钮
      if (btn.parentElement !== document.body) {
        document.body.appendChild(btn);
        btn.style.position = 'fixed';
        btn.style.right = '20px';
        btn.style.bottom = '130px';
        btn.style.zIndex = '99980';
        btn.style.margin = '0';
      }
    }
  }

  function updateEntryBadge() {
    const pill = document.querySelector('#' + NS + '-entry .' + NS + '-count-pill');
    if (pill) pill.textContent = String(selectedMap.size);
    const tbCount = document.getElementById(NS + '-tb-count');
    if (tbCount) tbCount.textContent = String(selectedMap.size);
    const tbPageCount = document.getElementById(NS + '-tb-page-count');
    if (tbPageCount) tbPageCount.textContent = String(pageItemsMap.size);
    const tbProg = document.getElementById(NS + '-tb-page-progress');
    if (tbProg && selectAllState.running) {
      tbProg.textContent = `正在获取其他页 ${selectAllState.done}/${selectAllState.total}`;
    }
    const selAllBtn = document.getElementById(NS + '-tb-sel-all');
    if (selAllBtn) {
      if (selectAllState.running) {
        selAllBtn.textContent = '取消获取';
        selAllBtn.title = '正在获取其他页，点击取消获取（已选条目保留）';
      } else {
        selAllBtn.textContent = '全选全部';
        selAllBtn.title = '全选当前页，并获取其他分页的全部条目';
      }
    }
  }

  /* ========================= 工具条（列表上方批量选择栏） ========================= */

  function placeToolbar() {
    if (!isSupportedListPage()) return;
    let tb = document.getElementById(NS + '-toolbar');
    if (!tb) {
      tb = document.createElement('div');
      tb.id = NS + '-toolbar';
      tb.className = NS + '-toolbar';
      tb.innerHTML = `
        <label style="display:inline-flex;align-items:center;gap:3px;cursor:pointer;margin:0;" title="开启后在每个条目标题旁显示勾选框">
          <input type="checkbox" id="${NS}-tb-cb-enabled"> 显示勾选框
        </label>
        <label style="display:inline-flex;align-items:center;gap:3px;cursor:pointer;margin:0;" title="开启后点击条目卡片的空白或信息文字区域即可勾选/取消；封面图片、标题等链接仍正常跳转（需同时开启「显示勾选框」）">
          <input type="checkbox" id="${NS}-tb-click-mode"> 点卡片勾选
        </label>
        <button type="button" id="${NS}-tb-sel-vis">全选本屏</button>
        <button type="button" id="${NS}-tb-sel-all">全选全部</button>
        <button type="button" id="${NS}-tb-inv">反选</button>
        <button type="button" id="${NS}-tb-clear">清空</button>
        <select id="${NS}-tb-type-filter" title="按类型筛选后快速勾选（混合目录很方便）">
          <option value="">按类型勾选…</option>
          <option value="2">仅选动画</option>
          <option value="4">仅选游戏</option>
          <option value="1">仅选书籍</option>
          <option value="3">仅选音乐</option>
          <option value="6">仅选三次元</option>
        </select>
        <input type="search" id="${NS}-tb-kw" placeholder="标题关键词…" style="width:110px;">
        <button type="button" id="${NS}-tb-kw-add" title="追加勾选标题包含关键词的条目">加选匹配</button>
        <button type="button" id="${NS}-tb-kw-only" title="只勾选标题包含关键词的条目（清除其他勾选）">仅选匹配</button>
        <span style="flex:1"></span>
        <span id="${NS}-tb-page-progress" style="font-size:11px;color:#888;white-space:nowrap;"></span>
        <span>已选 <b id="${NS}-tb-count" style="color:#e06388;">0</b> / 本页 <b id="${NS}-tb-page-count">0</b></span>
        <button type="button" class="${NS}-primary-tool" id="${NS}-tb-open">一键整理已选项</button>
      `;
      bindToolbarEvents(tb);
    }

    // 插入位置：优先放在 #browserTools 下方（紧跟视图切换栏下方，非常醒目），否则放在 #browserItemList 上方
    const browserTools = document.getElementById('browserTools');
    if (browserTools && browserTools.parentNode) {
      if (tb.previousElementSibling !== browserTools) {
        browserTools.insertAdjacentElement('afterend', tb);
      }
    } else {
      const firstList = document.getElementById('browserItemList');
      if (firstList && firstList.parentNode && tb.previousElementSibling !== firstList) {
        firstList.insertAdjacentElement('beforebegin', tb);
      }
    }

    document.getElementById(NS + '-tb-cb-enabled').checked = !!settings.checkboxesEnabled;
    syncClickModeClass();
    updateEntryBadge();
  }

  function bindToolbarEvents(tb) {
    const $ = (id) => tb.querySelector('#' + id);

    $(NS + '-tb-cb-enabled').addEventListener('change', (e) => {
      settings.checkboxesEnabled = e.target.checked;
      saveSettings();
      ensureItemCheckboxes(true);
    });

    $(NS + '-tb-click-mode').addEventListener('change', () => {
      settings.clickCardMode = $(NS + '-tb-click-mode').checked;
      saveSettings();
      syncClickModeClass();
    });
    // 恢复记忆的点卡片勾选开关
    if (settings.clickCardMode) {
      $(NS + '-tb-click-mode').checked = true;
    }

    $(NS + '-tb-sel-vis').addEventListener('click', () => {
      for (const item of collectPageItems()) {
        if (isElementVisible(item.el)) selectedMap.set(item.id, item);
      }
      syncAllSelectionUI();
    });

    $(NS + '-tb-sel-all').addEventListener('click', () => {
      selectAllAcrossPages();
    });

    $(NS + '-tb-inv').addEventListener('click', () => {
      cancelCrossPageSelectAll();
      for (const item of collectPageItems()) {
        if (selectedMap.has(item.id)) selectedMap.delete(item.id);
        else selectedMap.set(item.id, item);
      }
      syncAllSelectionUI();
    });

    $(NS + '-tb-clear').addEventListener('click', () => {
      cancelCrossPageSelectAll();
      selectedMap.clear();
      syncAllSelectionUI();
    });

    $(NS + '-tb-type-filter').addEventListener('change', (e) => {
      const typeId = Number(e.target.value);
      if (!typeId) return;
      for (const item of collectPageItems()) {
        if (item.typeId === typeId) selectedMap.set(item.id, item);
      }
      e.target.value = '';
      syncAllSelectionUI();
      toast(`已加选该类型条目（当前共选中 ${selectedMap.size} 项）`);
    });

    const getKwMatches = () => {
      const kw = $(NS + '-tb-kw').value.trim().toLowerCase();
      if (!kw) return [];
      return collectPageItems().filter((it) => it.title.toLowerCase().includes(kw));
    };
    $(NS + '-tb-kw-add').addEventListener('click', () => {
      const matched = getKwMatches();
      for (const it of matched) selectedMap.set(it.id, it);
      syncAllSelectionUI();
      toast(`关键词加选 ${matched.length} 项，当前共选中 ${selectedMap.size} 项`);
    });
    $(NS + '-tb-kw-only').addEventListener('click', () => {
      cancelCrossPageSelectAll();
      const matched = getKwMatches();
      selectedMap.clear();
      for (const it of matched) selectedMap.set(it.id, it);
      syncAllSelectionUI();
      toast(`仅选中匹配关键词的 ${matched.length} 项`);
    });
    $(NS + '-tb-kw').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $(NS + '-tb-kw-add').click();
      }
    });

    $(NS + '-tb-open').addEventListener('click', () => openPanel());
  }

  function syncClickModeClass() {
    document.body.classList.toggle(NS + '-click-mode', !!(settings.clickCardMode && settings.checkboxesEnabled));
  }

  /* ========================= 页面条目勾选框注入与同步 ========================= */

  function ensureItemCheckboxes(force) {
    const pageType = getPageDefaultTypeId();
    const items = collectPageItems();
    pageItemsMap = new Map(items.map((i) => [i.id, i]));

    // 清理已从页面消失的条目 DOM 引用（不自动删除勾选记录，方便跨页累积勾选后统一处理）
    for (const [id, snap] of selectedMap.entries()) {
      if (!snap.el || !snap.el.isConnected) {
        // 尝试在最新 items 中找回
        const cur = pageItemsMap.get(id);
        if (cur) selectedMap.set(id, cur);
      } else {
        // 更新为最新的 DOM 引用和标题
        const cur = pageItemsMap.get(id);
        if (cur) selectedMap.set(id, { ...cur, title: cur.title || snap.title });
      }
    }

    const container = document.getElementById('browserItemList') || document.getElementById('columnSubjectBrowserA');
    const list = items;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      let label = it.el.querySelector(':scope .' + NS + '-check-label');
      if (!label) {
        if (!settings.checkboxesEnabled && !force) continue;
        label = document.createElement('label');
        label.className = NS + '-check-label';
        label.title = '勾选后可批量整理（Shift+点击复选框可连选）';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = NS + '-check';
        cb.setAttribute('data-subject-id', it.id);
        label.appendChild(cb);

        // 阻止冒泡触发条目卡片点击或链接跳转
        label.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('click', (e) => {
          e.stopPropagation();
          handleCheckToggle(it.id, i, cb.checked, e.shiftKey);
        });

        // 插入位置：优先放标题 h3 开头（最醒目且不遮封面），网格/精简兜底放 .inner 或 el 首部
        const h3 = it.el.querySelector('h3');
        if (h3) {
          h3.insertBefore(label, h3.firstChild);
        } else {
          const inner = it.el.querySelector('.inner') || it.el;
          inner.insertBefore(label, inner.firstChild);
          label.style.marginBottom = '2px';
        }
        label.classList.toggle(NS + '-check-label-hidden', !settings.checkboxesEnabled);
      } else {
        label.classList.toggle(NS + '-check-label-hidden', !settings.checkboxesEnabled);
      }

      const cb = label.querySelector('input');
      const checked = selectedMap.has(it.id);
      if (cb.checked !== checked) cb.checked = checked;
      it.el.classList.toggle(NS + '-selected-item', checked);
    }

    syncEntryBadgeSafe();
  }

  function syncEntryBadgeSafe() {
    updateEntryBadge();
  }

  function handleCheckToggle(subjectId, domIndex, checked, isShift) {
    const items = collectPageItems();
    if (isShift && lastClickedDomIndex >= 0 && domIndex >= 0 && lastClickedDomIndex !== domIndex) {
      const a = Math.min(lastClickedDomIndex, domIndex);
      const b = Math.max(lastClickedDomIndex, domIndex);
      for (let k = a; k <= b; k++) {
        const it = items[k];
        if (!it || !isElementVisible(it.el)) continue;
        if (checked) selectedMap.set(it.id, it);
        else selectedMap.delete(it.id);
      }
    } else {
      const it = items.find((x) => x.id === subjectId) || pageItemsMap.get(subjectId);
      if (it) {
        if (checked) selectedMap.set(it.id, it);
        else selectedMap.delete(it.id);
      }
    }
    if (domIndex >= 0) lastClickedDomIndex = domIndex;
    syncAllSelectionUI();
  }

  function syncAllSelectionUI() {
    // 同步页面复选框和选中样式（不重建 DOM，性能高）
    for (const it of collectPageItems()) {
      const cb = it.el.querySelector(':scope .' + NS + '-check');
      const checked = selectedMap.has(it.id);
      if (cb && cb.checked !== checked) cb.checked = checked;
      it.el.classList.toggle(NS + '-selected-item', checked);
    }
    updateEntryBadge();
    if (panelState.open) renderSelectedList();
  }

  // ========================= 跨页全选（全选全部：当前页即时选中 + 后台获取其他分页） =========================

  function cancelCrossPageSelectAll() {
    selectAllState.token++;
    for (const ctrl of Array.from(selectAllState.controllers)) {
      try { ctrl.abort(); } catch (_) {}
    }
    selectAllState.controllers.clear();
    selectAllState.running = false;
    selectAllState.done = 0;
    selectAllState.total = 0;
    const prog = document.getElementById(NS + '-tb-page-progress');
    if (prog) prog.textContent = '';
    updateEntryBadge();
  }

  // 解析当前页面分页信息：总页数、当前页、各页码链接（优先页面真实链接，缺省用 ?page=N 生成）
  function getCrossPageInfo() {
    const curUrl = new URL(location.href);
    const curParam = Number(curUrl.searchParams.get('page'));
    let currentPage = curParam > 0 ? Math.floor(curParam) : 1;
    let totalPages = 1;
    const pageLinks = new Map();

    document.querySelectorAll('a[href]').forEach((a) => {
      if (a.closest && a.closest('#' + NS + '-panel-root')) return;
      const href = a.getAttribute('href') || '';
      if (!href || href.indexOf('javascript:') === 0 || href === '#') return;
      const m = href.match(/[?&]page=(\d+)/) || href.match(/\/page\/(\d+)/);
      if (!m) return;
      const n = parseInt(m[1], 10);
      if (!n || n < 1 || n > 10000) return;
      let resolved;
      try { resolved = new URL(href, location.href); } catch (_) { return; }
      if (resolved.origin !== location.origin) return;
      if (!pageLinks.has(n)) pageLinks.set(n, resolved.href);
      if (n > totalPages) totalPages = n;
    });

    document.querySelectorAll('.p_edge, #multipage, .page_inner').forEach((el) => {
      if (el.closest && el.closest('#' + NS + '-panel-root')) return;
      const txt = (el.textContent || '').trim();
      let m = txt.match(/\(\s*(\d+)\s*\/\s*(\d+)\s*\)/);
      if (!m && el.classList && el.classList.contains('p_edge')) m = txt.match(/(\d+)\s*\/\s*(\d+)/);
      if (!m) return;
      const c = parseInt(m[1], 10);
      const t = parseInt(m[2], 10);
      if (t > totalPages) totalPages = t;
      if (!(curParam > 0) && c > 0) currentPage = c;
    });

    if (currentPage > totalPages) totalPages = currentPage;
    if (!isFinite(totalPages) || totalPages < 1) totalPages = 1;
    if (totalPages > 1000) totalPages = 1000;
    return { currentPage, totalPages, pageLinks, curUrl };
  }

  function buildCrossPageUrl(pageNo, info) {
    if (info.pageLinks && info.pageLinks.has(pageNo)) return info.pageLinks.get(pageNo);
    try {
      const u = new URL(info.curUrl.href);
      u.searchParams.set('page', String(pageNo));
      u.hash = '';
      return u.href;
    } catch (_) { return ''; }
  }

  // 从其他分页 HTML 中解析条目（与当前页使用相同的条目提取规则）
  function extractItemsFromPageHtml(html, fallbackType) {
    try {
      const Parser = window.DOMParser || DOMParser;
      const doc = new Parser().parseFromString(html, 'text/html');
      const els = getItemElements(doc);
      const out = [];
      const seen = new Set();
      for (const el of els) {
        const it = extractItem(el, fallbackType);
        if (it && !seen.has(it.id)) {
          seen.add(it.id);
          out.push(it);
        }
      }
      return out;
    } catch (_) { return []; }
  }

  async function fetchOtherPageHtml(url, token) {
    if (!url || typeof window.fetch !== 'function') return null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (token !== selectAllState.token) return null;
      const ctrl = new AbortController();
      selectAllState.controllers.add(ctrl);
      const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 12000);
      try {
        const resp = await window.fetch(url, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: ctrl.signal,
          headers: { 'Accept': 'text/html,application/xhtml+xml' }
        });
        clearTimeout(timer);
        if (resp.status === 429 || resp.status >= 500) {
          if (attempt < 2) await sleep(1200 * attempt);
          continue;
        }
        if (!resp.ok) return null;
        return await resp.text();
      } catch (_) {
        clearTimeout(timer);
        if (token !== selectAllState.token) return null;
        if (attempt < 2) await sleep(600);
      } finally {
        clearTimeout(timer);
        selectAllState.controllers.delete(ctrl);
      }
    }
    return null;
  }

  // 跨页全选缓存：按列表页（去掉 page 参数）缓存全部页的精简条目（id/标题/类型），内存 + sessionStorage，30 分钟有效
  function getSelectAllCacheKey() {
    try {
      const u = new URL(location.href);
      u.searchParams.delete('page');
      u.hash = '';
      const qs = u.searchParams.toString();
      return SELECT_ALL_CACHE_PREFIX + u.pathname + (qs ? '?' + qs : '');
    } catch (_) { return ''; }
  }

  function readSelectAllCacheRows(key, totalPages) {
    if (!key || !totalPages) return null;
    const now = Date.now();
    const mem = selectAllState.cache;
    if (mem && mem.key === key && mem.totalPages === totalPages && Array.isArray(mem.rows) && (now - mem.ts) <= SELECT_ALL_CACHE_TTL) {
      return mem.rows;
    }
    try {
      if (!window.sessionStorage) return null;
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.rows) || !obj.ts) return null;
      if ((now - obj.ts) > SELECT_ALL_CACHE_TTL) return null;
      if (obj.totalPages !== totalPages) return null;
      selectAllState.cache = { key: key, ts: obj.ts, totalPages: totalPages, rows: obj.rows };
      return obj.rows;
    } catch (_) { return null; }
  }

  function cachedRowsToItems(rows) {
    const out = [];
    for (const row of rows || []) {
      if (!Array.isArray(row) || !row[0]) continue;
      const id = String(row[0]);
      if (!/^\d+$/.test(id)) continue;
      const type = row[2];
      out.push({
        id: id,
        title: String(row[1] || ('条目 #' + id)),
        href: '/subject/' + id,
        typeId: (type === '' || type == null) ? null : Number(type),
        el: null,
        relatedId: ''
      });
    }
    return out;
  }

  function writeSelectAllCache(key, totalPages, collectedMap) {
    if (!key || !totalPages || !collectedMap || !collectedMap.size) return;
    const rows = [];
    for (const it of collectedMap.values()) {
      if (!it || !it.id || !/^\d+$/.test(String(it.id))) continue;
      rows.push([String(it.id), String(it.title || ''), (it.typeId == null ? '' : Number(it.typeId))]);
    }
    if (!rows.length) return;
    const payload = { ts: Date.now(), totalPages: totalPages, rows: rows };
    selectAllState.cache = { key: key, ts: payload.ts, totalPages: totalPages, rows: rows };
    try {
      if (window.sessionStorage) sessionStorage.setItem(key, JSON.stringify(payload));
    } catch (_) { /* 配额满等失败时仍保留内存缓存 */ }
  }

  // 「全选全部」：立即全选当前页；若存在其他分页，2 路小并发后台获取并逐页追加，工具栏显示小字进度
  async function selectAllAcrossPages() {
    if (selectAllState.running) {
      // 获取中再次点击：取消当前后台获取（保留已选条目）；再点一次即重新获取
      cancelCrossPageSelectAll();
      toast('已取消获取其他页（已选条目保留），再次点击「全选全部」可重新获取', 3200);
      return;
    }

    // 当前页先立即全选（无延迟）
    const currentItems = collectPageItems();
    const collected = new Map();
    for (const item of currentItems) {
      selectedMap.set(item.id, item);
      collected.set(item.id, item);
    }
    syncAllSelectionUI();

    const info = getCrossPageInfo();
    const totalPages = info.totalPages;
    if (totalPages <= 1) return;

    // 已抓取完成过且缓存有效：直接合并全部分页缓存，不再重新请求（清空勾选后再次点「全选全部」立即全选）
    const cacheKey = getSelectAllCacheKey();
    const cachedRows = readSelectAllCacheRows(cacheKey, totalPages);
    if (cachedRows && cachedRows.length) {
      const cachedIds = new Set(cachedRows.map((r) => (Array.isArray(r) ? String(r[0]) : '')).filter(Boolean));
      const coversCurrentPage = currentItems.length > 0 && currentItems.every((it) => cachedIds.has(String(it.id)));
      if (coversCurrentPage) {
        for (const it of cachedRowsToItems(cachedRows)) {
          if (!selectedMap.has(it.id)) selectedMap.set(it.id, it);
        }
        syncAllSelectionUI();
        const totalSelectedCached = selectedMap.size;
        toast(`已直接使用缓存选中全部页：共已选 ${totalSelectedCached} 项`, 3200);
        addLog(`跨页全选（缓存）：已选 ${totalSelectedCached} 项（本页 ${pageItemsMap.size} 项）`, 'info');
        return;
      }
    }

    const otherPages = [];
    for (let p = 1; p <= totalPages; p++) {
      if (p !== info.currentPage) otherPages.push(p);
    }
    if (!otherPages.length) return;
    if (typeof window.fetch !== 'function') {
      toast('当前浏览器环境不支持获取其他分页，仅已全选本页', 3200);
      return;
    }

    const token = ++selectAllState.token;
    selectAllState.controllers.clear();
    selectAllState.running = true;
    selectAllState.done = 0;
    selectAllState.total = totalPages;
    const setProgress = () => {
      if (token !== selectAllState.token) return;
      const el = document.getElementById(NS + '-tb-page-progress');
      if (el) el.textContent = `正在获取其他页 ${selectAllState.done}/${totalPages}`;
    };
    setProgress();
    updateEntryBadge();

    const fallbackType = getPageDefaultTypeId();
    let failedPages = 0;
    let nextIdx = 0;
    const worker = async () => {
      while (true) {
        if (token !== selectAllState.token) return;
        const idx = nextIdx++;
        if (idx >= otherPages.length) return;
        const pageNo = otherPages[idx];
        const url = buildCrossPageUrl(pageNo, info);
        const html = await fetchOtherPageHtml(url, token);
        if (token !== selectAllState.token) return;
        if (!html) {
          failedPages++;
        } else {
          const items = extractItemsFromPageHtml(html, fallbackType);
          for (const it of items) {
            if (token !== selectAllState.token) return;
            if (!selectedMap.has(it.id)) selectedMap.set(it.id, it);
            if (!collected.has(it.id)) collected.set(it.id, it);
          }
          if (!items.length) failedPages++;
        }
        selectAllState.done++;
        syncAllSelectionUI();
        setProgress();
        if (idx < otherPages.length - 1) await sleep(120);
      }
    };

    try {
      const workers = [];
      const workerCount = Math.min(2, otherPages.length);
      for (let k = 0; k < workerCount; k++) workers.push(worker());
      await Promise.all(workers);
    } catch (_) {
      failedPages++;
    }

    if (token !== selectAllState.token) return; // 已被清空/反选等操作取消
    selectAllState.running = false;
    updateEntryBadge();
    const pEl = document.getElementById(NS + '-tb-page-progress');
    if (pEl) {
      if (failedPages) {
        pEl.textContent = `其他页获取完成（${failedPages} 页失败）`;
        setTimeout(() => {
          if (token === selectAllState.token) {
            const el = document.getElementById(NS + '-tb-page-progress');
            if (el) el.textContent = '';
          }
        }, 3000);
      } else {
        pEl.textContent = '';
        writeSelectAllCache(cacheKey, totalPages, collected);
      }
    }
    const totalSelected = selectedMap.size;
    addLog(`跨页全选完成：已选 ${totalSelected} 项（本页 ${pageItemsMap.size} 项）`, 'info');
    toast(`跨页全选完成：共已选 ${totalSelected} 项`, 3200);
  }

  let clickDelegationBound = false;

  // 开启「点卡片勾选」后：点击条目卡片的非链接区域（空白/信息文字）即可勾选/取消；封面、标题等链接仍正常跳转，无需快捷键
  function installPageClickDelegation() {
    if (clickDelegationBound) return;
    clickDelegationBound = true;

    document.addEventListener('click', (e) => {
      if (!settings.checkboxesEnabled) return;
      if (e.target.closest('#' + NS + '-panel-root, #' + NS + '-toolbar, .' + NS + '-toolbar, #dock')) return;
      const label = e.target.closest('.' + NS + '-check-label');
      if (label) return; // 勾选框自身已处理

      const itemEl = e.target.closest('li[id^="item_"], #browserItemList > .item, #columnSubjectBrowserA .item');
      if (!itemEl) return;
      // 排除非本列表区域的卡片（如右栏推荐）
      if (itemEl.closest('#columnSubjectBrowserB, .SidePanel, #headerNeue2')) return;

      if (!settings.clickCardMode) return;
      // 封面、标题等链接与按钮/输入框等交互控件保持正常跳转或操作；只拦截卡片非链接区域用于勾选
      if (e.target.closest('a, button, input, select, textarea, .thickbox')) return;

      e.preventDefault();
      e.stopPropagation();

      const items = collectPageItems();
      const domIndex = items.findIndex((it) => it.el === itemEl);
      let sid = domIndex >= 0 ? items[domIndex].id : '';
      if (!sid) {
        const m = itemEl.id.match(/^item_(\d+)$/);
        if (m) sid = m[1];
      }
      if (!sid) return;

      const nextChecked = !selectedMap.has(sid);
      handleCheckToggle(sid, domIndex, nextChecked, false);
    }, true);
  }

  /* ========================= 收藏读写接口（网页表单安全模式） ========================= */

  // 带超时与退避的 fetch
  async function fetchWithRetry(url, options, cfg) {
    const maxRetries = (cfg && cfg.retries != null) ? cfg.retries : 3;
    let attempt = 0;
    let lastErr = null;
    let extraDelay = 0;

    while (attempt <= maxRetries) {
      if (runner.stopRequested) {
        const e = new Error('已手动停止');
        e.abortedByUser = true;
        throw e;
      }
      // 若此前有并发请求触发 429，先等全局冷却结束，避免多个 worker 一起撞限流
      while (Date.now() < runner.rateLimitUntil && !runner.stopRequested) {
        await sleep(Math.min(200, Math.max(20, runner.rateLimitUntil - Date.now())));
      }
      if (runner.stopRequested) {
        const e = new Error('已手动停止');
        e.abortedByUser = true;
        throw e;
      }
      const ctrl = new AbortController();
      runner.abortControllers.add(ctrl);
      const timeoutMs = (cfg && cfg.timeoutMs) || 25000;
      const timer = setTimeout(() => {
        try { ctrl.abort(); } catch (_) {}
      }, timeoutMs);

      try {
        const resp = await fetch(url, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: ctrl.signal,
          ...options,
        });
        clearTimeout(timer);
        runner.abortControllers.delete(ctrl);

        if (resp.status === 429 || resp.status >= 500) {
          // 限流或服务器错误：指数退避后重试
          lastErr = new Error('HTTP ' + resp.status + (resp.status === 429 ? '（触发限流，自动减速）' : '（服务器繁忙）'));
          if (resp.status === 429) {
            extraDelay += 4000;
            runner.rateLimitUntil = Math.max(runner.rateLimitUntil, Date.now() + 6000);
            if (!runner._last429LogAt || Date.now() - runner._last429LogAt > 5000) {
              runner._last429LogAt = Date.now();
              addLog('⚠️ 检测到 Bangumi 限流（HTTP 429）：已启动全局冷却并自动减速重试，无需手动干预', 'warn');
            }
          }
          attempt++;
          if (attempt > maxRetries) {
            lastErr.noRetry = true;
            throw lastErr;
          }
          await sleepInterruptible(1800 * attempt + extraDelay);
          continue;
        }
        if (!resp.ok) {
          // 4xx（除 429 外）通常不是临时性错误（如 401/403/404），不重试
          const httpErr = new Error('HTTP ' + resp.status);
          httpErr.noRetry = true;
          throw httpErr;
        }
        return resp;
      } catch (err) {
        clearTimeout(timer);
        runner.abortControllers.delete(ctrl);
        if (err && (err.abortedByUser || runner.stopRequested)) {
          const e = new Error('已手动停止');
          e.abortedByUser = true;
          throw e;
        }
        if (err && err.noRetry) throw err;
        lastErr = err.name === 'AbortError' ? new Error('请求超时（' + Math.round(timeoutMs / 1000) + '秒）') : err;
        attempt++;
        if (attempt > maxRetries) throw lastErr;
        await sleepInterruptible(1500 * attempt);
      }
    }
    throw lastErr || new Error('请求失败');
  }

  // 根据用户参数计算某条目最终要提交的表单参数
  // 返回 { params, changesText, skipReason }
  function buildFormPayload(subjectId, info, item, cfg) {
    const willChangeStatus = cfg.statusId != null; // 用户选择了目标状态（一键状态）
    const tagMode = cfg.ignoreParams ? 'none' : cfg.tagMode;
    const hasTagOp = tagMode && tagMode !== 'none' && (tagMode === 'overwrite' || String(cfg.tagsText || '').trim() !== '');
    const hasRatingOp = !cfg.ignoreParams && cfg.rating !== 'keep' && cfg.rating !== '' && cfg.rating != null;
    const hasCommentOp = !cfg.ignoreParams && cfg.commentMode && cfg.commentMode !== 'keep' &&
      !(cfg.commentMode === 'set' && String(cfg.commentText || '').trim() === '');
    const hasPrivacyOp = !cfg.ignoreParams && cfg.privacyMode && cfg.privacyMode !== 'keep';

    if (!willChangeStatus && !hasTagOp && !hasRatingOp && !hasCommentOp && !hasPrivacyOp) {
      return { skipReason: '未选择要修改的内容' };
    }

    const origInterestNum = Number(info.origInterest);
    const wasCollected = /^[1-5]$/.test(info.origInterest);

    if (cfg.skipUncollected && !wasCollected) {
      return { skipReason: '按设置跳过未收藏条目' };
    }

    // 组装完整表单字段（保留原表单的所有隐藏字段及原 tags/rating/comment/privacy）
    const params = new URLSearchParams();
    for (const [k, v] of info.rawEntries || []) {
      if (typeof v === 'string' && !params.has(k)) params.set(k, v);
    }

    // 确保基本字段存在（防止缺失字段被服务端置空）
    params.set('comment', info.origComment);
    params.set('tags', info.origTags);
    params.set('rating', info.origRating && info.origRating !== '0' ? info.origRating : '0');
    if (info.origPrivacy) params.set('privacy', info.privacyValue);
    else params.delete('privacy');

    const changes = [];

    // 状态处理
    let finalInterest = wasCollected ? origInterestNum : 0;
    if (willChangeStatus) {
      finalInterest = Number(cfg.statusId);
      params.set('interest', String(finalInterest));
      if (!wasCollected || origInterestNum !== finalInterest) {
        changes.push('状态→' + statusLabel(finalInterest, item.typeId, cfg.verbPref));
      } else {
        changes.push('状态保持' + statusLabel(finalInterest, item.typeId, cfg.verbPref));
      }
    } else {
      // 未指定状态，但有标签/评分等写操作时，未收藏条目需要一个初始状态才能保存
      if (!wasCollected) {
        finalInterest = Number(cfg.defaultStatusForTag || '1');
        params.set('interest', String(finalInterest));
        changes.push('收藏为' + statusLabel(finalInterest, item.typeId, cfg.verbPref));
      } else {
        params.set('interest', String(finalInterest));
      }
    }

    // 标签处理
    if (hasTagOp) {
      const newTags = mergeTags(info.origTags, tagMode, cfg.tagsText);
      const cleanNew = parseTagInput(newTags).join(' ');
      const cleanOld = parseOldTags(info.origTags).join(' ');
      if (cleanNew !== cleanOld || tagMode === 'overwrite') {
        params.set('tags', cleanNew);
        const modeTxt = tagMode === 'overwrite' ? '覆盖标签' : tagMode === 'remove' ? '移除标签' : '追加标签';
        changes.push(`${modeTxt}「${tagMode === 'remove' ? parseTagInput(cfg.tagsText).join(' ') : parseTagInput(cleanNew).join(' ')}」`.slice(0, 120));
      } else {
        changes.push('标签无变化');
      }
    }

    // 评分处理
    if (hasRatingOp) {
      params.set('rating', String(cfg.rating));
      changes.push(Number(cfg.rating) === 0 ? '清除评分' : '评分→' + cfg.rating + '分');
    }

    // 短评处理
    if (hasCommentOp) {
      const newComment = cfg.commentMode === 'clear' ? '' : String(cfg.commentText || '');
      params.set('comment', newComment);
      changes.push(cfg.commentMode === 'clear' ? '清空短评' : '修改短评');
    }

    // 隐私处理
    if (hasPrivacyOp) {
      if (cfg.privacyMode === 'private') {
        params.set('privacy', info.privacyValue || '1');
        changes.push('设为仅自己可见');
      } else {
        params.delete('privacy');
        changes.push('设为公开');
      }
    }

    params.set('update', '保存');
    params.set('referer', 'ajax');

    return { params, changesText: changes.join('；') || '无实质变更', skipReason: '' };
  }

  // 执行单条条目：读表单 -> 计算参数 -> POST 保存 -> （可选）补完进度
  async function processOneItem(item, cfg) {
    const id = item.id;
    // 1. GET /update/{id} 读取当前真实收藏数据
    const formInfo = await loadInterestFormWithEntries(id);

    // 2. 计算参数
    const built = buildFormPayload(id, formInfo, item, cfg);
    if (built.skipReason) {
      return { ok: false, skipped: true, message: built.skipReason };
    }

    // 3. POST 保存
    const resp = await fetchWithRetry(formInfo.action, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: built.params.toString(),
    }, { retries: 3 });

    const text = await resp.text();
    if (/\/login/.test(resp.url || '') && !/collectBoxForm/.test(text)) {
      const err = new Error('登录状态失效，请重新登录');
      err.fatalAuth = true;
      throw err;
    }

    // 4. 可选严格回读校验
    if (cfg.verify) {
      await sleep(300);
      const checkInfo = await loadInterestFormWithEntries(id);
      if (cfg.statusId != null && checkInfo.origInterest !== String(cfg.statusId)) {
        throw new Error('回读校验未通过：收藏状态未变为目标值');
      }
      if (!cfg.ignoreParams && cfg.tagMode === 'overwrite') {
        const expected = parseTagInput(cfg.tagsText).map((s) => s.toLowerCase()).sort().join('|');
        const actual = parseOldTags(checkInfo.origTags).map((s) => s.toLowerCase()).sort().join('|');
        if (expected !== actual) throw new Error('回读校验未通过：标签未完全生效');
      }
    }

    // 5. 可选：一键看/玩过/读过时自动补完章节进度（官方私有接口）
    let progressNote = '';
    if (cfg.statusId === STATUS.collect && cfg.progressComplete && [1, 2, 6].includes(Number(item.typeId))) {
      try {
        const pResp = await fetchWithRetry('/p1/collections/subjects/' + encodeURIComponent(id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ type: 2, progress: true }),
        }, { retries: 1, timeoutMs: 20000 });
        await pResp.json().catch(() => ({}));
        progressNote = '，已补完章节进度';
      } catch (e) {
        if (e && e.abortedByUser) throw e;
        progressNote = '（章节进度补全未成功，可手动点格子）';
      }
    }

    return { ok: true, message: built.changesText + progressNote };
  }

  async function loadInterestFormWithEntries(subjectId) {
    const resp = await fetchWithRetry('/update/' + encodeURIComponent(subjectId), { method: 'GET' });
    const finalUrl = resp.url || '';
    const html = await resp.text();
    if (/\/login/.test(finalUrl) && !/collectBoxForm/.test(html)) {
      const err = new Error('登录状态失效，请刷新页面重新登录');
      err.fatalAuth = true;
      throw err;
    }
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let form = doc.getElementById('collectBoxForm');
    if (!form) {
      const forms = Array.from(doc.querySelectorAll('form'));
      form = forms.find((f) => (f.getAttribute('action') || '').includes('interest/update')) || null;
    }
    if (!form) {
      throw new Error('未找到收藏表单（可能未登录或被网站验证拦截）');
    }

    const checkedInterest = form.querySelector('input[name="interest"]:checked');
    const origInterest = checkedInterest ? String(checkedInterest.value) : '';
    const tagsInput = form.querySelector('#tags, [name="tags"]');
    const origTags = tagsInput ? String(tagsInput.value || '') : '';
    const commentInput = form.querySelector('[name="comment"]');
    const origComment = commentInput ? String(commentInput.value || '') : '';
    const ratingChecked = form.querySelector('input[name="rating"]:checked');
    const origRating = ratingChecked ? String(ratingChecked.value) : '0';
    const privacyCheckbox = form.querySelector('input[name="privacy"]');
    const origPrivacy = !!(privacyCheckbox && privacyCheckbox.checked);
    const privacyValue = (privacyCheckbox && privacyCheckbox.value) || '1';

    // 用原生 FormData 收集表单所有字段（保留隐藏域如 formhash 等）
    const rawEntries = [];
    try {
      const fd = new FormData(form);
      for (const pair of fd.entries()) rawEntries.push(pair);
    } catch (_) {}

    let action = form.getAttribute('action') || '';
    if (!action) action = `/subject/${subjectId}/interest/update`;
    const actionUrl = new URL(action, location.origin);

    return {
      action: actionUrl.pathname + actionUrl.search,
      origInterest,
      origTags,
      origComment,
      origRating,
      origPrivacy,
      privacyValue,
      rawEntries,
    };
  }

  /* ========================= 批量队列调度 ========================= */

  async function runBatch(cfg, overrideItems) {
    if (cfg && cfg.execMode === 'parallel') {
      return runBatchParallel(cfg, overrideItems);
    }
    if (runner.running) {
      toast('已有批量任务正在运行中');
      return;
    }
    if (!isLoggedIn()) {
      toast('请先登录 Bangumi 账号，再执行批量整理', 3600);
      return;
    }

    const sourceItems = overrideItems || Array.from(selectedMap.values());
    // 重新刷新 DOM 引用
    const fresh = collectPageItems();
    const freshMap = new Map(fresh.map((x) => [x.id, x]));
    const queue = sourceItems.map((it) => freshMap.get(it.id) || it);

    if (!queue.length) {
      toast('请先勾选要整理的条目', 2800);
      return;
    }

    runner.running = true;
    runner.paused = false;
    runner.stopRequested = false;
    runner.rateLimitUntil = 0;
    runner.abortControllers.clear();
    runner.activeTitles.clear();
    runner.total = queue.length;
    runner.done = 0;
    runner.success = 0;
    runner.failed = 0;
    runner.skipped = 0;
    runner.lastParams = cfg;
    runner.statusMap.clear();
    for (const it of queue) runner.statusMap.set(it.id, { state: 'pending', text: '等待中' });
    const serialInterval = Math.max(120, Number(cfg.intervalMs != null ? cfg.intervalMs : settings.intervalMs) || 600);

    try {
    openPanel(); // 确保面板可见以展示进度
    setControlsRunningState();
    addLog(`开始批量整理，共 ${queue.length} 个条目；间隔 ${serialInterval}ms`, 'info');
    updateProgressUI();

    for (let i = 0; i < queue.length; i++) {
      if (runner.stopRequested) {
        for (let j = i; j < queue.length; j++) {
          const rest = queue[j];
          runner.statusMap.set(rest.id, { state: 'skip', text: '未执行（已停止）' });
          runner.skipped++;
        }
        runner.done = queue.length;
        updateProgressUI();
        renderSelectedList();
        break;
      }

      // 暂停等待循环
      while (runner.paused && !runner.stopRequested) {
        updateProgressUI('已暂停');
        await sleep(250);
      }
      if (runner.stopRequested) continue;

      const item = queue[i];
      runner.currentTitle = item.title;
      runner.statusMap.set(item.id, { state: 'run', text: '处理中…' });
      markItemPageBadge(item.id, '处理中', 'run');
      updateProgressUI();
      renderSelectedList();

      try {
        const res = await processOneItem(item, cfg);
        if (res.skipped) {
          runner.skipped++;
          runner.statusMap.set(item.id, { state: 'skip', text: '跳过：' + res.message });
          addLog(`⏭ [${escapePlain(item.title)}] 跳过：${res.message}`, 'warn');
          markItemPageBadge(item.id, '已跳过', '');
        } else {
          runner.success++;
          runner.statusMap.set(item.id, { state: 'ok', text: res.message });
          addLog(`✅ [${escapePlain(item.title)}] ${res.message}`, 'ok');
          markItemPageBadge(item.id, '✔ ' + res.message.slice(0, 16), 'ok');
        }
      } catch (err) {
        if (err && err.abortedByUser) {
          runner.statusMap.set(item.id, { state: 'skip', text: '已停止' });
          runner.skipped++;
          addLog(`⏹ [${escapePlain(item.title)}] 已被手动停止`, 'warn');
          continue;
        }
        runner.failed++;
        const msg = (err && err.message) ? err.message : String(err);
        runner.statusMap.set(item.id, { state: 'fail', text: '失败：' + msg });
        addLog(`❌ [${escapePlain(item.title)}] ${msg}`, 'err');
        markItemPageBadge(item.id, '✘ ' + msg.slice(0, 14), 'fail');
        if (err && err.fatalAuth) {
          addLog('登录态已失效，批量任务自动中止。请重新登录后再试！', 'err');
          toast('登录失效，已中止批量任务', 4500);
          runner.stopRequested = true;
        }
      }

      runner.done++;
      updateProgressUI();
      renderSelectedList();

      // 请求间隔（最后一条后不额外等待）；使用可中断等待，点停止/暂停时最多约 100ms 返回
      if (i < queue.length - 1 && !runner.stopRequested) {
        await sleepInterruptible(serialInterval);
      }
    }
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      addLog('批量任务异常中止：' + msg, 'err');
      toast('批量任务异常中止：' + msg, 4200);
      for (const it of queue) {
        const st = runner.statusMap.get(it.id);
        if (st && st.state === 'pending') {
          runner.statusMap.set(it.id, { state: 'skip', text: '未执行（异常中止）' });
          runner.skipped++;
        }
      }
      runner.done = runner.total;
    } finally {
      runner.running = false;
      runner.paused = false;
      runner.currentTitle = '';
      runner.activeTitles.clear();
      setControlsRunningState();
      updateProgressUI();
      renderSelectedList();
      addLog(`本轮结束：成功 ${runner.success}，失败 ${runner.failed}，跳过/未执行 ${runner.skipped}，共 ${runner.total}`, runner.failed ? 'warn' : 'info');
      toast(`批量整理结束：成功 ${runner.success}，失败 ${runner.failed}，跳过 ${runner.skipped}`, 4200);
    }
  }

  function abortAllActiveRequests() {
    for (const ctrl of Array.from(runner.abortControllers)) {
      try { ctrl.abort(); } catch (_) {}
    }
  }

  // 并发模式下的单条处理（计数与状态集中在此，JS 单线程事件循环下对 runner 计数自增是安全的）
  async function processQueueItem(item, cfg) {
    runner.statusMap.set(item.id, { state: 'run', text: '处理中…' });
    runner.activeTitles.add(item.title);
    runner.currentTitle = item.title;
    markItemPageBadge(item.id, '处理中', 'run');
    updateProgressUI();
    renderSelectedList();

    try {
      const res = await processOneItem(item, cfg);
      if (res.skipped) {
        runner.skipped++;
        runner.statusMap.set(item.id, { state: 'skip', text: '跳过：' + res.message });
        addLog(`⏭ [${escapePlain(item.title)}] 跳过：${res.message}`, 'warn');
        markItemPageBadge(item.id, '已跳过', '');
      } else {
        runner.success++;
        runner.statusMap.set(item.id, { state: 'ok', text: res.message });
        addLog(`✅ [${escapePlain(item.title)}] ${res.message}`, 'ok');
        markItemPageBadge(item.id, '✔ ' + res.message.slice(0, 16), 'ok');
      }
    } catch (err) {
      if (err && err.abortedByUser) {
        runner.statusMap.set(item.id, { state: 'skip', text: '已停止' });
        runner.skipped++;
        addLog(`⏹ [${escapePlain(item.title)}] 已被手动停止`, 'warn');
      } else {
        runner.failed++;
        const msg = (err && err.message) ? err.message : String(err);
        runner.statusMap.set(item.id, { state: 'fail', text: '失败：' + msg });
        addLog(`❌ [${escapePlain(item.title)}] ${msg}`, 'err');
        markItemPageBadge(item.id, '✘ ' + msg.slice(0, 14), 'fail');
        if (err && err.fatalAuth) {
          addLog('登录态已失效，批量任务自动中止。请重新登录后再试！', 'err');
          toast('登录失效，已中止批量任务', 4500);
          runner.stopRequested = true;
          abortAllActiveRequests();
        }
      }
    } finally {
      runner.activeTitles.delete(item.title);
      runner.done++;
      updateProgressUI();
      renderSelectedList();
    }
  }

  // 小并发 worker 池调度：固定 N 个并发通道同时处理队列，遇 429 全局冷却，支持暂停/继续/立即停止
  async function runBatchParallel(cfg, overrideItems) {
    if (runner.running) {
      toast('已有批量任务正在运行中');
      return;
    }
    if (!isLoggedIn()) {
      toast('请先登录 Bangumi 账号，再执行批量整理', 3600);
      return;
    }

    const sourceItems = overrideItems || Array.from(selectedMap.values());
    const fresh = collectPageItems();
    const freshMap = new Map(fresh.map((x) => [x.id, x]));
    const queue = sourceItems.map((it) => freshMap.get(it.id) || it);

    if (!queue.length) {
      toast('请先勾选要整理的条目', 2800);
      return;
    }

    const concurrency = Math.max(2, Math.min(5, Math.round(Number(cfg.concurrency) || settings.concurrency || 3)));
    const interval = Math.max(100, Number(cfg.intervalMs != null ? cfg.intervalMs : settings.intervalMs) || 600);

    runner.running = true;
    runner.paused = false;
    runner.stopRequested = false;
    runner.rateLimitUntil = 0;
    runner.abortControllers.clear();
    runner.activeTitles.clear();
    runner.total = queue.length;
    runner.done = 0;
    runner.success = 0;
    runner.failed = 0;
    runner.skipped = 0;
    runner.lastParams = Object.assign({}, cfg, { execMode: 'parallel', concurrency });
    runner.statusMap.clear();
    for (const it of queue) runner.statusMap.set(it.id, { state: 'pending', text: '等待中' });

    try {
    openPanel();
    setControlsRunningState();
    addLog(`开始批量整理，共 ${queue.length} 个条目；模式：小并发加速（同时 ${concurrency} 条），通道间隔 ${interval}ms`, 'info');
    updateProgressUI();

    let nextIndex = 0;
    const worker = async () => {
      while (!runner.stopRequested) {
        while (runner.paused && !runner.stopRequested) {
          updateProgressUI('已暂停');
          await sleep(200);
        }
        if (runner.stopRequested) break;

        const i = nextIndex++;
        if (i >= queue.length) break;

        await processQueueItem(queue[i], cfg);

        // 通道间隔：完成一条后间隔指定毫秒再取下一条（队列已空或已停止则不等待）
        if (!runner.stopRequested && nextIndex < queue.length) {
          await sleepInterruptible(interval);
        }
      }
    };

    const workers = [];
    for (let k = 0; k < concurrency; k++) workers.push(worker());
    await Promise.all(workers);
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      addLog('批量任务异常中止：' + msg, 'err');
      toast('批量任务异常中止：' + msg, 4200);
      abortAllActiveRequests();
    } finally {
      // 收尾：将未开始即停止的 pending 项统一计为跳过，保证 成功+失败+跳过 = 总数
      for (const it of queue) {
        const st = runner.statusMap.get(it.id);
        if (st && st.state === 'pending') {
          runner.statusMap.set(it.id, { state: 'skip', text: '未执行（已停止）' });
          runner.skipped++;
        }
      }
      runner.done = runner.total;

      runner.running = false;
      runner.paused = false;
      runner.currentTitle = '';
      runner.activeTitles.clear();
      setControlsRunningState();
      updateProgressUI();
      renderSelectedList();
      addLog(`本轮结束：成功 ${runner.success}，失败 ${runner.failed}，跳过/未执行 ${runner.skipped}，共 ${runner.total}`, runner.failed ? 'warn' : 'info');
      toast(`批量整理结束：成功 ${runner.success}，失败 ${runner.failed}，跳过 ${runner.skipped}`, 4200);
    }
  }

  function escapePlain(s) {
    return String(s || '').replace(/\s+/g, ' ');
  }

  function markItemPageBadge(subjectId, text, kind) {
    const itemEl = document.querySelector(`#browserItemList #item_${subjectId}, #browserItemList li[id="item_${subjectId}"]`)
      || Array.from(document.querySelectorAll('#browserItemList > *')).find((el) => {
        const a = el.querySelector('h3 a[href*="/subject/"]');
        return a && a.getAttribute('href').includes('/subject/' + subjectId);
      });
    if (!itemEl) return;
    const h3 = itemEl.querySelector('h3') || itemEl.querySelector('.inner') || itemEl;
    let badge = h3.querySelector(':scope .' + NS + '-result-badge');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = NS + '-result-badge';
      h3.appendChild(badge);
    }
    badge.className = NS + '-result-badge ' + (kind || '');
    badge.textContent = text;
  }

  /* ========================= 面板 UI ========================= */

  const panelState = {
    open: false,
    minimized: false,
    panelEl: null,
    shadeEl: null,
    listRenderLimit: 300,
  };

  function buildPanelDOM() {
    if (document.getElementById(NS + '-panel-root')) return;

    const shade = document.createElement('div');
    shade.id = NS + '-shade';
    shade.style.display = 'none';
    shade.addEventListener('mousedown', (e) => {
      if (e.target === shade && !runner.running) minimizePanel(false); // 运行中点击遮罩不隐藏，避免误以为丢失
    });
    document.body.appendChild(shade);

    const root = document.createElement('div');
    root.id = NS + '-panel-root';
    root.innerHTML = `
      <div class="${NS}-modal" id="${NS}-modal" role="dialog" aria-label="批量一键整理面板">
        <div class="${NS}-m-header" id="${NS}-m-drag">
          <h3>Bangumi 批量一键整理 <span style="font-size:11px;font-weight:normal;opacity:.92;">状态 · 标签 · 评分 · 短评 · 隐私</span></h3>
          <button type="button" id="${NS}-btn-min" title="最小化（后台继续运行）">—</button>
          <button type="button" id="${NS}-btn-close" title="关闭（运行中仅最小化）">×</button>
        </div>
        <div class="${NS}-m-body" id="${NS}-m-body">

          <div class="${NS}-sec">
            <div class="${NS}-sec-title">
              <span>一、一键修改收藏状态</span>
              <label style="font-weight:normal;font-size:12px;cursor:pointer;color:#666;">
                <input type="checkbox" id="${NS}-cfg-ignore"> 忽略下方其他参数，仅改状态
              </label>
            </div>
            <div class="${NS}-status-grid" id="${NS}-status-grid">
              <button type="button" class="${NS}-st-btn s-wish" data-st="1"></button>
              <button type="button" class="${NS}-st-btn" data-st="2"></button>
              <button type="button" class="${NS}-st-btn s-do" data-st="3"></button>
              <button type="button" class="${NS}-st-btn s-hold" data-st="4">搁置</button>
              <button type="button" class="${NS}-st-btn s-drop" data-st="5">抛弃</button>
            </div>
          </div>

          <div class="${NS}-sec">
            <div class="${NS}-sec-title">
              <span>二、标签等整理参数</span>
            </div>
            <div class="${NS}-form-row">
              <label class="${NS}-lbl" for="${NS}-cfg-tagmode">标签操作</label>
              <select id="${NS}-cfg-tagmode" style="width:180px;">
                <option value="none">不修改标签</option>
                <option value="append">追加标签（保留原有标签）</option>
                <option value="overwrite">覆盖标签（替换原有全部标签）</option>
                <option value="remove">移除指定标签（从原标签中删去）</option>
              </select>
              <input type="text" id="${NS}-cfg-tags" class="${NS}-grow" placeholder="">
            </div>
            <div class="${NS}-form-row" style="align-items:flex-start;">
              <label class="${NS}-lbl">常用标签</label>
              <div style="flex:1;">
                <div style="display:flex;align-items:flex-start;gap:6px;">
                  <div class="${NS}-chips" id="${NS}-chips" style="margin-top:0;flex:1;"></div>
                  <button type="button" class="${NS}-btn" id="${NS}-common-refresh" style="padding:1px 7px;font-size:12px;line-height:20px;flex-shrink:0;" title="重新收集常用标签（对应网站条目的公共常用标签）">↻</button>
                </div>
                <div id="${NS}-common-progress" style="font-size:11px;color:#888;margin-top:2px;"></div>
              </div>
            </div>
            <div class="${NS}-form-row" style="align-items:flex-start;">
              <label class="${NS}-lbl">我的标签</label>
              <div style="flex:1;">
                <div style="display:flex;align-items:flex-start;gap:6px;">
                  <div class="${NS}-chips" id="${NS}-my-chips" style="margin-top:0;flex:1;"></div>
                  <button type="button" class="${NS}-btn" id="${NS}-my-refresh" style="padding:1px 7px;font-size:12px;line-height:20px;flex-shrink:0;" title="重新同步我的标签（网站记录的当前用户个人标签）">↻</button>
                </div>
                <div id="${NS}-my-progress" style="font-size:11px;color:#888;margin-top:2px;"></div>
              </div>
            </div>
            <div class="${NS}-form-row">
              <label class="${NS}-lbl" for="${NS}-cfg-rating">评分</label>
              <select id="${NS}-cfg-rating" style="width:160px;">
                <option value="keep">不修改评分</option>
                <option value="10">10 分</option>
                <option value="9">9 分</option>
                <option value="8">8 分</option>
                <option value="7">7 分</option>
                <option value="6">6 分</option>
                <option value="5">5 分</option>
                <option value="4">4 分</option>
                <option value="3">3 分</option>
                <option value="2">2 分</option>
                <option value="1">1 分</option>
                <option value="0">0（清除原评分）</option>
              </select>
              <label class="${NS}-lbl" for="${NS}-cfg-privacy" style="width:auto;margin-left:10px;">可见性</label>
              <select id="${NS}-cfg-privacy" style="width:150px;">
                <option value="keep">不修改</option>
                <option value="public">公开</option>
                <option value="private">仅自己可见</option>
              </select>
            </div>
            <div class="${NS}-form-row">
              <label class="${NS}-lbl" for="${NS}-cfg-commentmode">短评吐槽</label>
              <select id="${NS}-cfg-commentmode" style="width:140px;">
                <option value="keep">不修改短评</option>
                <option value="set">设置为自定义内容</option>
                <option value="clear">清空短评</option>
              </select>
              <input type="text" id="${NS}-cfg-comment" class="${NS}-grow" placeholder="自定义短评内容（选择「设置为自定义内容」后生效）" disabled>
            </div>
            <div class="${NS}-form-row">
              <label class="${NS}-lbl" for="${NS}-cfg-defstatus">未收藏处理</label>
              <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="${NS}-cfg-skipuncollected"> 跳过未收藏的条目
              </label>
              <select id="${NS}-cfg-defstatus" style="width:115px;font-size:12px;padding:2px 4px;" title="条目未收藏时仅改标签等参数的默认收藏状态">
                <option value="1">想X（想看/想玩…）</option>
                <option value="2">X过（看过/玩过…）</option>
              </select>
            </div>
          </div>

          <div class="${NS}-sec">
            <div class="${NS}-sec-title">
              <span>三、已勾选条目</span>
              <span style="font-weight:normal;font-size:12px;">
                <button type="button" class="${NS}-btn" id="${NS}-sel-invert" style="padding:2px 8px;font-size:11px;">反选本页</button>
                <button type="button" class="${NS}-btn" id="${NS}-sel-clear" style="padding:2px 8px;font-size:11px;margin-left:4px;">清空勾选</button>
              </span>
            </div>
            <div class="${NS}-form-row" style="margin-bottom:6px;">
              <input type="search" id="${NS}-sel-search" placeholder="在已选列表中搜索标题…" class="${NS}-grow">
              <button type="button" class="${NS}-btn" id="${NS}-sel-add-page" title="把本页所有可见条目加入勾选">加选本页全部可见</button>
            </div>
            <div class="${NS}-sel-box" id="${NS}-sel-box"></div>
            <div class="${NS}-muted" id="${NS}-sel-summary" style="margin-top:4px;"></div>
          </div>

          <div class="${NS}-sec">
            <div class="${NS}-sec-title">
              <span>四、执行与进度</span>
            </div>
            <div class="${NS}-form-row" style="margin-bottom:6px;">
              <label class="${NS}-lbl" for="${NS}-cfg-execmode">执行模式</label>
              <select id="${NS}-cfg-execmode" style="width:135px;">
                <option value="serial">慢速串行</option>
                <option value="parallel">小并发加速</option>
              </select>
              <label class="${NS}-lbl" for="${NS}-cfg-concurrency" style="margin-left:10px;">并发数</label>
              <input type="number" id="${NS}-cfg-concurrency" min="2" max="5" step="1" style="width:60px;" title="同时处理的条目数，建议 2–3，最大 5（并发越高越容易触发 Bangumi 限流 429）">
            </div>
            <div class="${NS}-form-row">
              <label class="${NS}-lbl" for="${NS}-cfg-interval">请求间隔</label>
              <input type="number" id="${NS}-cfg-interval" min="150" max="10000" step="50" style="width:90px;"> ms
              <label style="display:inline-flex;align-items:center;gap:4px;margin-left:8px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="${NS}-cfg-progress"> 标为已看/玩过/读过时补完章节进度
              </label>
              <label style="display:inline-flex;align-items:center;gap:4px;margin-left:8px;cursor:pointer;font-size:12px;" title="每次保存后再读一次确认真的写入成功，开启后耗时翻倍">
                <input type="checkbox" id="${NS}-cfg-verify"> 严格回读校验
              </label>
            </div>
            <div class="${NS}-prog-wrap"><div class="${NS}-prog-bar" id="${NS}-prog-bar"></div></div>
            <div style="display:flex;justify-content:space-between;font-size:12px;color:#555;" id="${NS}-prog-text">尚未开始</div>

            <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:center;">
              <button type="button" class="${NS}-btn ${NS}-main" id="${NS}-run-params">▶ 按下方参数执行整理</button>
              <button type="button" class="${NS}-btn" id="${NS}-btn-pause" disabled>⏸ 暂停</button>
              <button type="button" class="${NS}-btn ${NS}-btn-danger" id="${NS}-btn-stop" disabled>⏹ 停止</button>
              <button type="button" class="${NS}-btn" id="${NS}-btn-retry" title="只对上一轮失败的条目重新执行上一次参数">↻ 重试失败项</button>
              <span style="flex:1"></span>
              <button type="button" class="${NS}-btn" id="${NS}-btn-export">导出日志</button>
              <button type="button" class="${NS}-btn" id="${NS}-btn-refresh" title="刷新页面查看最新显示效果">刷新页面</button>
            </div>
            <div class="${NS}-log-box" id="${NS}-log-box"></div>
          </div>

        </div>
      </div>
    `;
    document.body.appendChild(root);

    // 最小化气泡
    const mini = document.createElement('div');
    mini.id = NS + '-mini-bubble';
    mini.textContent = '展开批量整理';
    mini.addEventListener('click', () => restorePanel());
    document.body.appendChild(mini);

    // 绑定面板内部事件
    bindPanelEvents();
    updateStatusButtonsText();
    loadDefaultPanelFormValues();
    renderChips();
    renderSelectedList();
  }

  function syncExecModeUI() {
    const modeEl = document.getElementById(NS + '-cfg-execmode');
    const concEl = document.getElementById(NS + '-cfg-concurrency');
    if (!modeEl || !concEl) return;
    const isParallel = modeEl.value === 'parallel';
    concEl.disabled = !isParallel || runner.running;
    concEl.style.opacity = isParallel ? '1' : '0.5';
  }

  function loadDefaultPanelFormValues() {
    const $ = (id) => document.getElementById(id);
    const intervalEl = $(NS + '-cfg-interval');
    if (intervalEl) intervalEl.value = String(settings.intervalMs || 600);
    const modeEl = $(NS + '-cfg-execmode');
    if (modeEl) modeEl.value = settings.execMode === 'parallel' ? 'parallel' : 'serial';
    const concEl = $(NS + '-cfg-concurrency');
    if (concEl) concEl.value = String(Math.max(2, Math.min(5, Math.round(Number(settings.concurrency) || 3))));
    syncExecModeUI();
    const progEl = $(NS + '-cfg-progress');
    if (progEl) progEl.checked = !!settings.progressComplete;
    const tagsEl = $(NS + '-cfg-tags');
    if (tagsEl && !tagsEl.value && settings.lastTagsText) {
      const cleanedTags = sanitizeSavedTagsText(settings.lastTagsText);
      tagsEl.value = cleanedTags;
      if (cleanedTags !== settings.lastTagsText) {
        settings.lastTagsText = cleanedTags;
        saveSettings();
      }
    }
    const defStEl = $(NS + '-cfg-defstatus');
    if (defStEl) defStEl.value = settings.lastDefaultStatusForTag || '1';
  }

  function bindPanelEvents() {
    const $ = (id) => document.getElementById(NS + '-' + id);

    $('btn-min').addEventListener('click', () => minimizePanel(false));
    $('btn-close').addEventListener('click', () => {
      if (runner.running) {
        minimizePanel(false);
        toast('任务仍在后台运行，点击右下角胶囊可再次打开面板', 3200);
      } else {
        closePanel();
      }
    });

    // 拖拽移动面板（通过 transform 调整位置）
    const modal = $('modal');
    const header = $('m-drag');
    let dragging = false, startX = 0, startY = 0, curDx = 0, curDy = 0;
    header.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      startX = e.clientX - curDx;
      startY = e.clientY - curDy;
      modal.classList.add(NS + '-dragging');
      const onMove = (ev) => {
        if (!dragging) return;
        curDx = ev.clientX - startX;
        curDy = ev.clientY - startY;
        // 限制在视口合理范围
        const maxX = window.innerWidth * 0.45;
        const maxY = window.innerHeight * 0.4;
        curDx = Math.max(-maxX, Math.min(maxX, curDx));
        curDy = Math.max(-maxY, Math.min(maxY, curDy));
        modal.style.transform = `translate(calc(-50% + ${curDx}px), ${curDy}px)`;
      };
      const onUp = () => {
        dragging = false;
        modal.classList.remove(NS + '-dragging');
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    $('cfg-interval').addEventListener('change', (e) => {
      const v = Math.max(150, Math.min(10000, Number(e.target.value) || 600));
      e.target.value = String(v);
      settings.intervalMs = v;
      saveSettings();
    });

    const commonRefreshBtn = $('common-refresh');
    if (commonRefreshBtn) commonRefreshBtn.addEventListener('click', () => {
      ensureCommonTagsCollect(true);
    });
    const myRefreshBtn = $('my-refresh');
    if (myRefreshBtn) myRefreshBtn.addEventListener('click', () => {
      ensureMyTagsCollect(true);
    });

    $('cfg-execmode').addEventListener('change', (e) => {
      settings.execMode = e.target.value === 'parallel' ? 'parallel' : 'serial';
      saveSettings();
      syncExecModeUI();
    });

    $('cfg-concurrency').addEventListener('change', (e) => {
      const v = Math.max(2, Math.min(5, Math.round(Number(e.target.value) || 3)));
      e.target.value = String(v);
      settings.concurrency = v;
      saveSettings();
    });

    $('cfg-progress').addEventListener('change', (e) => {
      settings.progressComplete = e.target.checked;
      saveSettings();
    });

    $('cfg-tags').addEventListener('input', (e) => {
      settings.lastTagsText = e.target.value;
      saveSettings();
    });

    $('cfg-defstatus').addEventListener('change', (e) => {
      settings.lastDefaultStatusForTag = e.target.value;
      saveSettings();
    });

    $('cfg-commentmode').addEventListener('change', (e) => {
      $('cfg-comment').disabled = e.target.value !== 'set';
      if (e.target.value === 'set') $('cfg-comment').focus();
    });

    // 五个一键状态按钮
    document.querySelectorAll('#' + NS + '-status-grid [data-st]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const st = Number(btn.getAttribute('data-st'));
        triggerBatch({ statusId: st });
      });
    });

    $('run-params').addEventListener('click', () => {
      triggerBatch({ statusId: null });
    });

    $('btn-pause').addEventListener('click', () => {
      if (!runner.running) return;
      runner.paused = !runner.paused;
      $('btn-pause').textContent = runner.paused ? '▶ 继续' : '⏸ 暂停';
      addLog(runner.paused ? '已请求暂停（当前请求完成后暂停）' : '继续执行', 'info');
      setControlsRunningState();
    });

    $('btn-stop').addEventListener('click', () => {
      if (!runner.running) return;
      runner.stopRequested = true;
      runner.paused = false;
      abortAllActiveRequests();
      addLog('正在停止批量任务…', 'warn');
      setControlsRunningState();
    });

    $('btn-retry').addEventListener('click', () => {
      if (runner.running) return;
      const failedIds = Array.from(runner.statusMap.entries())
        .filter(([, v]) => v.state === 'fail')
        .map(([k]) => String(k));
      if (!failedIds.length) {
        toast('当前没有失败项需要重试');
        return;
      }
      if (!runner.lastParams) {
        toast('没有可复用的上次参数');
        return;
      }
      const items = failedIds.map((id) => selectedMap.get(id) || pageItemsMap.get(id) || { id, title: '条目 #' + id, typeId: getPageDefaultTypeId() });
      triggerBatch(runner.lastParams, items, true);
    });

    $('btn-export').addEventListener('click', exportLogs);
    $('btn-refresh').addEventListener('click', () => {
      if (runner.running) {
        toast('批量任务正在运行，请等结束或停止后再刷新');
        return;
      }
      location.reload();
    });

    $('sel-invert').addEventListener('click', () => {
      cancelCrossPageSelectAll();
      for (const item of collectPageItems()) {
        if (selectedMap.has(item.id)) selectedMap.delete(item.id);
        else selectedMap.set(item.id, item);
      }
      syncAllSelectionUI();
    });
    $('sel-clear').addEventListener('click', () => {
      cancelCrossPageSelectAll();
      selectedMap.clear();
      syncAllSelectionUI();
    });
    $('sel-search').addEventListener('input', () => renderSelectedList());
    $('sel-add-page').addEventListener('click', () => {
      for (const item of collectPageItems()) {
        if (isElementVisible(item.el)) selectedMap.set(item.id, item);
      }
      syncAllSelectionUI();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && panelState.open && !panelState.minimized) {
        minimizePanel(false);
      }
    });
  }

  function collectUiParams() {
    const $ = (id) => document.getElementById(id);
    const tagMode = $(NS + '-cfg-tagmode').value;
    const tagsText = $(NS + '-cfg-tags').value;
    return {
      tagMode,
      tagsText,
      rating: $(NS + '-cfg-rating').value,
      commentMode: $(NS + '-cfg-commentmode').value,
      commentText: $(NS + '-cfg-comment').value,
      privacyMode: $(NS + '-cfg-privacy').value,
      skipUncollected: $(NS + '-cfg-skipuncollected').checked,
      defaultStatusForTag: $(NS + '-cfg-defstatus').value,
      progressComplete: $(NS + '-cfg-progress').checked,
      verify: $(NS + '-cfg-verify').checked,
      ignoreParams: $(NS + '-cfg-ignore').checked,
      intervalMs: Math.max(150, Number($(NS + '-cfg-interval').value) || settings.intervalMs),
      execMode: $(NS + '-cfg-execmode').value === 'parallel' ? 'parallel' : 'serial',
      concurrency: Math.max(2, Math.min(5, Math.round(Number($(NS + '-cfg-concurrency').value) || settings.concurrency || 3))),
      verbPref: settings.verbPref || 'auto',
    };
  }

  function triggerBatch(partial, customItems, skipConfirm) {
    if (runner.running) {
      toast('已有批量任务正在运行，请先等待完成或点击停止');
      return;
    }
    if (selectAllState.running) {
      toast(`正在获取其他页 ${selectAllState.done}/${selectAllState.total}，请等跨页全选完成后再执行`, 3200);
      return;
    }
    const ui = collectUiParams();
    const cfg = Object.assign({}, ui, partial || {});
    // 一键状态按钮点击时：如果勾选了“忽略下方参数”，临时覆盖 ignoreParams 为 true 用于本次；不改动用户表单勾选状态
    if (partial && partial.statusId != null) {
      // cfg.ignoreParams 已取自复选框，保留用户选择即可
    } else {
      cfg.ignoreParams = false; // 「按参数执行整理」按钮始终尊重下方所有参数
    }
    settings.intervalMs = cfg.intervalMs;
    settings.execMode = cfg.execMode;
    settings.concurrency = cfg.concurrency;
    saveSettings();

    const items = customItems || Array.from(selectedMap.values());
    if (!items.length) {
      toast('请先勾选要整理的条目（可用上方「全选本屏」「按类型勾选」或 Shift 连选）', 3600);
      return;
    }

    // 校验参数有效性
    const tagOpActive = !cfg.ignoreParams && cfg.tagMode !== 'none' && String(cfg.tagsText || '').trim() !== '';
    const tagClearAll = !cfg.ignoreParams && cfg.tagMode === 'overwrite' && String(cfg.tagsText || '').trim() === '';
    const hasAnyParam = cfg.statusId != null || tagOpActive || tagClearAll ||
      (!cfg.ignoreParams && cfg.rating !== 'keep') ||
      (!cfg.ignoreParams && cfg.commentMode !== 'keep') ||
      (!cfg.ignoreParams && cfg.privacyMode !== 'keep');

    if (!hasAnyParam) {
      toast('请至少选择一种修改：点击上方一键状态按钮，或在参数区选择标签/评分/短评/隐私修改', 3800);
      return;
    }
    if (!cfg.ignoreParams && cfg.commentMode === 'set' && String(cfg.commentText || '').trim() === '') {
      toast('短评选择了「设置为自定义内容」但内容为空：请填写内容，或改选「清空短评」', 4200);
      return;
    }

    // 生成确认摘要
    const lines = [];
    lines.push(`即将对勾选的 ${items.length} 个条目执行批量整理：`);
    if (cfg.statusId != null) {
      lines.push(`• 收藏状态：统一改为「${statusLabel(cfg.statusId, null, cfg.verbPref === 'auto' ? '' : cfg.verbPref) || statusLabel(cfg.statusId, 2, '看') }」${cfg.verbPref === 'auto' ? '（按条目各自类型自动对应：看/玩/读/听）' : ''}`);
      if (cfg.statusId === STATUS.collect && cfg.progressComplete) lines.push('• 同时补完章节进度：开启');
    }
    if (!cfg.ignoreParams) {
      if (cfg.tagMode === 'append' && tagOpActive) lines.push(`• 标签：追加 ${parseTagInput(cfg.tagsText).map((t) => '「' + t + '」').join('')}（保留原标签）`);
      if (cfg.tagMode === 'remove' && tagOpActive) lines.push(`• 标签：移除 ${parseTagInput(cfg.tagsText).map((t) => '「' + t + '」').join('')}`);
      if (cfg.tagMode === 'overwrite') lines.push(`• 标签：【覆盖】全部原有标签为「${parseTagInput(cfg.tagsText).join(' ') || '（空，清空全部标签！）'}」`);
      if (cfg.rating !== 'keep') lines.push(`• 评分：${cfg.rating === '0' ? '清除评分' : cfg.rating + ' 分'}`);
      if (cfg.commentMode === 'set') lines.push(`• 短评：修改为「${String(cfg.commentText || '').slice(0, 60)}」`);
      if (cfg.commentMode === 'clear') lines.push('• 短评：清空原短评');
      if (cfg.privacyMode !== 'keep') lines.push(`• 可见性：${cfg.privacyMode === 'private' ? '仅自己可见' : '公开'}`);
    }
    if (cfg.skipUncollected) lines.push('• 将跳过未收藏的条目');
    if (cfg.execMode === 'parallel') {
      lines.push(`• 执行模式：小并发加速（同时 ${cfg.concurrency} 条并行，通道间隔 ${cfg.intervalMs}ms）`);
      lines.push('  ⚠️ 并发模式更快但请求更密集，可能触发 Bangumi 限流（已内置 429 全局冷却与自动重试）');
    } else {
      lines.push(`• 请求间隔：${cfg.intervalMs}ms（慢速串行·安全模式，自动重试网络错误，限流自动减速）`);
    }
    lines.push('', '是否确认开始执行？');

    if (!skipConfirm) {
      if (!window.confirm(lines.join('\n'))) return;
    } else {
      // 失败重试也弹出简化确认，避免误触
      if (!window.confirm(`确认按上次参数重试这 ${items.length} 个失败条目？`)) return;
    }

    runBatch(cfg, items);
  }

  function updateStatusButtonsText() {
    const pref = settings.verbPref || 'auto';
    const countMap = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    document.querySelectorAll('#' + NS + '-status-grid [data-st]').forEach((btn) => {
      const st = Number(btn.getAttribute('data-st'));
      let labelHtml = '';
      let subHtml = '';
      if (st === 4 || st === 5) {
        labelHtml = escapeHtml(statusLabel(st, null, '看'));
        subHtml = st === 4 ? '暂时放下' : '不再接触';
      } else if (pref !== 'auto') {
        labelHtml = escapeHtml(statusLabel(st, null, pref));
        subHtml = st === 1 ? '标记为想看/想玩' : st === 2 ? '标记为已完成' : '标记为进行中';
      } else {
        // auto 模式：分析当前已勾选条目的类型分布
        const typesPresent = new Set();
        for (const it of selectedMap.values()) {
          if (it.typeId && SUBJECT_TYPES[it.typeId]) typesPresent.add(SUBJECT_TYPES[it.typeId].verb);
        }
        const verbs = Array.from(typesPresent);
        if (verbs.length === 1) {
          labelHtml = escapeHtml(statusLabel(st, null, verbs[0]));
          subHtml = '匹配所选类型';
        } else if (verbs.length === 0) {
          const pageType = getPageDefaultTypeId();
          labelHtml = escapeHtml(statusLabel(st, pageType, '看'));
          subHtml = '按条目类型自动适配';
        } else {
          // 混合类型：主文案用简洁的 想X / X过 / 在X，下方小字列出当前涉及的动词
          labelHtml = st === 1 ? '想X' : st === 2 ? 'X过' : '在X';
          subHtml = '按类型对应：' + verbs.join(' / ');
        }
      }
      btn.innerHTML = labelHtml;
      btn.title = `对当前勾选的 ${selectedMap.size} 个条目批量设为「${statusLabel(st, 2, pref === 'auto' ? '' : pref) || statusLabel(st, 2, '看')}」等状态（未在下方选择修改的标签、评分、短评均保留原值）`;
    });
  }

  // 常见动画制作公司标签识别（规范化去空格/点/横线后精确匹配）
  function isStudioTag(name) {
    const norm = String(name || '').toLowerCase().replace(/[\s.\-_&'’]/g, '');
    if (!norm) return false;
    const studios = [
      'sunrise', '日升', '京都动画', '京阿尼', 'kyotoanimation', 'a1pictures', 'a1picture',
      'mappa', 'madhouse', 'productionig', 'bones', 'cloverworks', 'witstudio', 'studiopierrot', 'pierrot',
      'shaft', 'jcstaff', '吉卜力', 'スタジオジブリ', 'gainax', 'ufotable', 'paworks', 'studio五组',
      '动画工房', 'lidenfilms', 'actas', 'satelight', 'davidproduction', 'aic', 'silverlink',
      'c2c', 'synergysp', 'trigger', 'gohands', 'emtsquared', 'passione', 'tnk', 'asread', 'studiodeen',
      '東映アニメーション', '东映动画', '东映アニメーション', 'studiobind', 'studiovoln', 'studio3hz',
      'tmsentertainment', 'gallop', 'khara', 'comixwavefilms', 'graphinica', 'studiomassa', 'studiochizu',
      'diomedea', 'diomedéa', 'olm'
    ];
    return studios.indexOf(norm) !== -1;
  }

  // 新番季度标签：[下一季度, 当前季度]，按 1/4/7/10 月四季循环
  function getSeasonTagLabels() {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const qm = m <= 3 ? 1 : m <= 6 ? 4 : m <= 9 ? 7 : 10;
    let ny = y;
    let nm = qm + 3;
    if (nm > 12) { nm = 1; ny = y + 1; }
    return [ny + '年' + nm + '月', y + '年' + qm + '月'];
  }

  function isQuarterTag(name) {
    return /^\d{4}年\d{1,2}月$/.test(String(name || '').trim());
  }

  function isValidTagName(name) {
    if (typeof name !== 'string') return false;
    const t = name.trim();
    if (!t || t.length > 30 || /\s/.test(t)) return false;
    if (t.indexOf('更多') === 0 || t.indexOf('收起') === 0 || t === '+') return false;
    return true;
  }

  // 推荐小圆片专用校验：过滤纯符号；不再过滤纯数字（如 1999、2008 是站点真实标签，人数已在解析阶段剥离）
  function isRecommendableTag(name) {
    if (!isValidTagName(name)) return false;
    const t = String(name).trim();
    if (/^[.,，。:：;；!！?？\-_+~～]+$/.test(t)) return false;
    return true;
  }

  // 只从 <small> 等人数节点提取数字，绝不污染标签名
  function extractCountNumber(text) {
    const digits = String(text || '').replace(/[^0-9]/g, '');
    if (!digits) return 0;
    return parseInt(digits, 10) || 0;
  }

  // 纯文本拆分「人数 + 标签名」：通吃 179剧场版 / 剧场版 179 / 剧场版179 / 532026年7月 / 21A-1Pictures
  function splitRawTagText(raw) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    if (/^\d{4}年\d{1,2}月$/.test(s)) return { name: s, count: 1 };

    // 季度标签粘连保护（年份本身是 4 位数字，绝不能把 2026 当人数）
    let m = s.match(/^(?:(\d{1,5})\s*)?((?:19|20)\d{2}年\d{1,2}月)(?:\s*(\d{1,5}))?\s*$/);
    if (m) {
      const cnt = m[1] ? parseInt(m[1], 10) : (m[3] ? parseInt(m[3], 10) : 1);
      return { name: m[2], count: cnt || 1 };
    }

    // 括号包裹人数：剧场版(179)
    m = s.match(/^(.*?)[（(]\s*(\d{1,6})\s*[)）]\s*$/);
    if (m && m[1].trim()) return { name: m[1].trim(), count: parseInt(m[2], 10) || 1 };

    // 空格分隔：科幻 271 / 1999 280（尾部数字是人数）
    m = s.match(/^(.+?)\s+(\d{1,6})$/);
    if (m && m[1].trim()) return { name: m[1].trim(), count: parseInt(m[2], 10) || 1 };

    // 头部数字+空格：179 剧场版
    m = s.match(/^(\d{1,6})\s+(.+)$/);
    if (m && m[2].trim()) return { name: m[2].trim(), count: parseInt(m[1], 10) || 1 };

    // 尾部数字粘连：剧场版179（末尾连续数字且前面以非数字结尾）
    m = s.match(/^(.+?\D)(\d{1,5})$/);
    if (m && m[1].trim()) return { name: m[1].trim(), count: parseInt(m[2], 10) || 1 };

    // 头部数字粘连：179剧场版 / 21A-1Pictures / 1OLM
    m = s.match(/^(\d{1,5})(\D.*)$/);
    if (m && m[2].trim()) return { name: m[2].trim(), count: parseInt(m[1], 10) || 1 };

    return { name: s, count: 1 };
  }

  // 从标签链接提取 { name, count }：网站真实结构为 <a class="l"><span>标签名</span> <small>人数</small></a>
  // 修复要点：人数只从 <small> 或去除标签名后的剩余文本提取；标签名优先取 data-add-tag / 非数字 <span> / href 的 tag 参数
  function parseTagLink(a) {
    if (!a || a.id === 'show_user_tags') return null;
    const raw = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (raw === '更多' || raw === '更多+' || raw === '更多 +' || raw === '收起') return null;

    const href = a.getAttribute('href') || '';
    const dataTag = (a.getAttribute('data-add-tag') || '').trim();

    // 人数：只从 <small> 中取（且排除「更多 +」提示）
    let cnt = 0;
    const smallEl = a.querySelector ? a.querySelector('small') : null;
    if (smallEl && (smallEl.textContent || '').indexOf('更多') === -1) {
      cnt = extractCountNumber(smallEl.textContent);
    }

    // href 中的纯标签名（/tag/xxx 或 ?tag=xxx）
    let hrefName = '';
    const hm = href.match(/\/tag\/([^?#]+)/) || href.match(/[?&]tag=([^&#]+)/);
    if (hm) {
      try { hrefName = decodeURIComponent(hm[1]).trim(); } catch (_) { hrefName = hm[1].trim(); }
    }

    let name = '';
    // 1) 原生收藏弹窗标签链接自带 data-add-tag，最准确
    if (dataTag && isValidTagName(dataTag)) {
      name = dataTag;
    }

    // 2) 非数字的 <span> 文本（排除 class 为 num/count/grey 的人数角标）
    let spanTextAny = '';
    if (!name && a.querySelectorAll) {
      const spans = Array.from(a.querySelectorAll('span'));
      for (const spEl of spans) {
        const st = (spEl.textContent || '').trim();
        const cls = String(spEl.className || '');
        if (!st || /num|count|grey/i.test(cls)) continue;
        if (!spanTextAny) spanTextAny = st;
        if (isValidTagName(st) && !/^\d+$/.test(st)) { name = st; break; }
      }
    }

    // 3) href 解码出的标签名（覆盖侧栏 179剧场版、?tag=xxx 以及数字标签名 1999）
    if (!name && hrefName && isValidTagName(hrefName)) {
      name = hrefName;
    }

    // 4) <a> 的直接文本节点（例如 <a><small>179</small>剧场版</a> 中的 剧场版）
    if (!name) {
      const directText = Array.from(a.childNodes || [])
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent || '').join('').trim();
      if (isValidTagName(directText) && !/^\d+$/.test(directText)) name = directText;
    }

    // 5) 非数字 span 兜底（仅当 href 无标签参数时；纯数字 span 更可能是人数而非标签名）
    if (!name && spanTextAny && isValidTagName(spanTextAny) && !/^\d+$/.test(spanTextAny)) name = spanTextAny;

    // 6) 全文拆分兜底
    if (!name) {
      const sp = splitRawTagText(raw);
      if (sp && isValidTagName(sp.name)) {
        name = sp.name;
        if (!cnt) cnt = sp.count;
      }
    }

    if (!name || !isValidTagName(name)) return null;
    name = name.trim();

    // 若没有 <small>，从全文去掉标签名后的剩余文本提取人数（如 179剧场版 -> 179）
    if (!cnt) {
      const lowRaw = raw.toLowerCase();
      const idx = lowRaw.indexOf(name.toLowerCase());
      if (idx >= 0) {
        const rest = (raw.slice(0, idx) + ' ' + raw.slice(idx + name.length)).trim();
        const dm = rest.match(/(\d{1,6})/);
        if (dm) cnt = parseInt(dm[1], 10) || 0;
      }
    }
    return { name: name, count: cnt || 1 };
  }

  // 汇总当前页面公共标签/侧栏链接的热度（排除本面板自身与「更多」按钮）
  function collectPageTagMap() {
    const map = new Map();
    const sel = 'a[href*="/tag/"], a[href*="?tag="], a[href*="&tag="], #userTagList a, .subject_tag_section a, .SimpleSidePanel .tagList a';
    document.querySelectorAll(sel).forEach((a) => {
      if (a.closest && a.closest('#' + NS + '-panel-root')) return;
      const p = parseTagLink(a);
      if (!p || !isValidTagName(p.name)) return;
      const low = p.name.toLowerCase();
      const prev = map.get(low);
      if (prev) prev.count += p.count;
      else map.set(low, { name: p.name, count: p.count });
    });
    return map;
  }

  // 清洗旧的缓存标签文本：还原「数字前缀粘连」脏标签、剔除纯人数数字残留，绝不误删正常自定义标签
  function sanitizeSavedTagsText(text) {
    try {
      const curTags = parseTagInput(text || '');
      if (!curTags.length) return text || '';
      const knownMap = collectPageTagMap();
      const out = [];
      const seen = new Set();
      for (const tok of curTags) {
        let t = tok;
        if (!knownMap.has(tok.toLowerCase()) && !isQuarterTag(tok)) {
          const sp = splitRawTagText(tok);
          if (sp && sp.count > 1 && isRecommendableTag(sp.name) && sp.name.toLowerCase() !== tok.toLowerCase()) {
            if (knownMap.has(sp.name.toLowerCase()) || isQuarterTag(sp.name)) t = sp.name;
          }
        }
        const low = t.toLowerCase();
        if (!seen.has(low)) { seen.add(low); out.push(t); }
      }
      return out.join(' ');
    } catch (_) {
      return text || '';
    }
  }

  function buildTagChip(t) {
    const chip = document.createElement('span');
    chip.className = NS + '-chip';
    chip.textContent = t;
    chip.title = '点击加入标签「' + t + '」到输入框';
    chip.addEventListener('click', () => {
      const input = document.getElementById(NS + '-cfg-tags');
      const modeSel = document.getElementById(NS + '-cfg-tagmode');
      if (!input || !modeSel) return;
      if (modeSel.value === 'none') modeSel.value = 'append';
      const cur = parseTagInput(input.value);
      if (!cur.some((x) => x.toLowerCase() === t.toLowerCase())) {
        cur.push(t);
        input.value = cur.join(' ');
      }
      input.dispatchEvent(new Event('input'));
    });
    return chip;
  }

  // ==================== 常用标签（对应网站条目公共常用标签：原「热门标签」重新定义为常用标签） ====================
  const COMMON_TAGS_MAX = 40;
  const COMMON_FETCH_CONCURRENCY = 5; // 小并发读取公开 API，24 个条目约 5 波完成
  const COMMON_HTML_FALLBACK_MAX = 8; // API 全部失败时，最多只对前 8 个条目回退抓详情页 HTML
  const COMMON_TAGS_CACHE_PREFIX = 'bgmBatchOrganizer.commonTags.v1:';
  const COMMON_TAGS_CACHE_TTL = 30 * 60 * 1000;
  const commonTagState = { token: 0, cacheKey: '', tags: [], running: false, rateLimitUntil: 0 };
  let commonHtmlFallbackBudget = COMMON_HTML_FALLBACK_MAX;

  function renderCommonChips(list) {
    const box = document.getElementById(NS + '-chips');
    if (!box) return;
    box.innerHTML = '';
    for (const t of (list || [])) {
      if (isRecommendableTag(t)) box.appendChild(buildTagChip(t));
    }
  }

  function commonTagsCacheKey(ids) {
    return COMMON_TAGS_CACHE_PREFIX + (location.pathname || '') + (location.search || '') + '|' + ids.join(',');
  }

  function readCommonTagsCache(key) {
    try {
      if (!window.sessionStorage) return null;
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.tags) || !obj.ts) return null;
      if (Date.now() - obj.ts > COMMON_TAGS_CACHE_TTL) return null;
      return obj.tags.filter(isRecommendableTag);
    } catch (_) { return null; }
  }

  function writeCommonTagsCache(key, tags) {
    try {
      if (!window.sessionStorage || !tags || !tags.length) return;
      sessionStorage.setItem(key, JSON.stringify({ ts: Date.now(), tags: tags }));
    } catch (_) {}
  }

  // 从详情页 HTML 解析网站原生「大家将 XX 标注为」标签区（.subject_tag_section），排除「更多 +」按钮
  function parseSubjectCommonTagsFromHtml(html) {
    const Parser = window.DOMParser || DOMParser;
    const doc = new Parser().parseFromString(html, 'text/html');
    let scope = doc.querySelector('.subject_tag_section');
    if (!scope) {
      const hdr = Array.from(doc.querySelectorAll('h2, h3, h4, div, span')).find((el) => {
        const txt = (el.textContent || '').trim();
        return txt.indexOf('标注为') !== -1 && txt.length < 60;
      });
      if (hdr) {
        let p = hdr;
        for (let up = 0; up < 4 && p; up++) {
          if (p.querySelectorAll && p.querySelectorAll('a[href*="/tag/"]').length >= 1) { scope = p; break; }
          p = p.parentElement;
        }
        if (!scope) scope = hdr.parentElement || hdr;
      }
    }
    if (!scope) scope = doc;
    const links = Array.from(scope.querySelectorAll('a.l, a[href*="/tag/"]'));
    const out = [];
    const seen = new Set();
    for (const a of links) {
      if (a.id === 'show_user_tags') continue;
      const p = parseTagLink(a);
      if (!p || !isRecommendableTag(p.name)) continue;
      const low = p.name.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push({ name: p.name, count: p.count || 1 });
    }
    return out;
  }

  // 获取单个条目的公共常用标签：优先官方 v0 API（name/count 天然分离），失败时在预算内回退详情页 HTML 解析
  async function fetchSubjectCommonTags(id) {
    if (typeof window.fetch !== 'function') return [];
    const apiTimeout = 5000;
    for (let attempt = 1; attempt <= 2; attempt++) {
      // 并发抓取触发 429 时先等全局冷却，避免多个 worker 一起撞限流
      while (Date.now() < commonTagState.rateLimitUntil) {
        await sleep(Math.min(500, Math.max(20, commonTagState.rateLimitUntil - Date.now())));
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, apiTimeout);
      try {
        const resp = await window.fetch('https://api.bgm.tv/v0/subjects/' + encodeURIComponent(id), {
          method: 'GET',
          credentials: 'omit',
          signal: ctrl.signal,
          headers: { 'Accept': 'application/json' }
        });
        clearTimeout(timer);
        if (resp.status === 429 || resp.status >= 500) {
          if (resp.status === 429) {
            commonTagState.rateLimitUntil = Math.max(commonTagState.rateLimitUntil, Date.now() + 2000);
          }
          if (attempt < 2) await sleep(resp.status === 429 ? 1200 : 700);
          continue;
        }
        if (resp.ok) {
          const data = await resp.json();
          if (data && Array.isArray(data.tags)) {
            const out = [];
            for (const t of data.tags) {
              const name = t && typeof t.name === 'string' ? t.name.trim() : '';
              if (!isRecommendableTag(name)) continue;
              const count = t && typeof t.count === 'number' && t.count > 0 ? t.count : 1;
              out.push({ name: name, count: count });
            }
            return out;
          }
        }
        break;
      } catch (_) {
        clearTimeout(timer);
        if (attempt < 2) await sleep(400);
      }
    }

    // 只对少数 API 失败条目回退详情页 HTML，避免整轮被坏条目拖慢
    if (commonHtmlFallbackBudget <= 0) return [];
    commonHtmlFallbackBudget--;
    const ctrl2 = new AbortController();
    const timer2 = setTimeout(() => { try { ctrl2.abort(); } catch (_) {} }, 6000);
    try {
      const resp = await window.fetch('/subject/' + encodeURIComponent(id), {
        method: 'GET',
        credentials: 'same-origin',
        signal: ctrl2.signal,
        headers: { 'Accept': 'text/html,application/xhtml+xml' }
      });
      clearTimeout(timer2);
      if (!resp.ok) return [];
      const html = await resp.text();
      return parseSubjectCommonTagsFromHtml(html);
    } catch (_) {
      clearTimeout(timer2);
      return [];
    }
  }

  function computeCommonTagsFromAgg(aggMap) {
    const arr = Array.from(aggMap.values());
    arr.sort((a, b) => (b.totalUsers - a.totalUsers) || (b.itemCount - a.itemCount));
    return arr.slice(0, COMMON_TAGS_MAX).map((x) => x.name);
  }

  function getPageSubjectIds() {
    let ids = collectPageItems().map((it) => String(it.id));
    ids = Array.from(new Set(ids)).filter(Boolean).slice(0, 24);
    if (!ids.length) {
      const domIds = [];
      document.querySelectorAll('#browserItemList a[href*="/subject/"], li a[href*="/subject/"]').forEach((a) => {
        const m = (a.getAttribute('href') || '').match(/\/subject\/(\d+)/);
        if (m && domIds.indexOf(m[1]) === -1) domIds.push(m[1]);
      });
      ids = domIds.slice(0, 24);
    }
    return ids;
  }

  // 第一行「常用标签」：对应网站条目的公共标签（大家标注为），按使用人数排序，不显示人数数字
  // 5 路并发读取官方 API + 完成即渐进渲染 + 本页 sessionStorage 缓存（30 分钟内秒开）
  function ensureCommonTagsCollect(force) {
    const box = document.getElementById(NS + '-chips');
    if (!box) return;
    const ids = getPageSubjectIds();
    const key = ids.join(',');
    if (!ids.length) {
      commonTagState.token++;
      commonTagState.running = false;
      commonTagState.tags = [];
      commonTagState.cacheKey = '';
      renderCommonChips([]);
      return;
    }
    const cacheKey = commonTagsCacheKey(ids);
    const prevKey = commonTagState.cacheKey;

    if (!force && commonTagState.tags.length && prevKey === key) {
      renderCommonChips(commonTagState.tags);
      return;
    }
    if (!force) {
      const cached = readCommonTagsCache(cacheKey);
      if (cached && cached.length) {
        commonTagState.token++;
        commonTagState.running = false;
        commonTagState.tags = cached;
        commonTagState.cacheKey = key;
        renderCommonChips(cached);
        return;
      }
    }
    if (commonTagState.running && prevKey === key && !force) return;
    if (typeof window.fetch !== 'function') return;

    const myToken = ++commonTagState.token;
    commonTagState.running = true;
    commonTagState.cacheKey = key;
    if (prevKey !== key) {
      commonTagState.tags = [];
      renderCommonChips([]);
    }
    commonHtmlFallbackBudget = COMMON_HTML_FALLBACK_MAX;

    const progressEl = () => document.getElementById(NS + '-common-progress');
    const pEl0 = progressEl();
    if (pEl0) pEl0.textContent = '常用标签收集 0/' + ids.length;

    const aggMap = new Map();
    let doneCount = 0;
    let nextIndex = 0;

    (async () => {
      const worker = async () => {
        while (true) {
          if (myToken !== commonTagState.token) return;
          // 批量写收藏运行时先让路，避免并发抢请求触发限流
          while (runner.running && myToken === commonTagState.token) {
            await sleep(1000);
          }
          if (myToken !== commonTagState.token) return;
          const i = nextIndex++;
          if (i >= ids.length) return;

          const tags = await fetchSubjectCommonTags(ids[i]);
          if (myToken !== commonTagState.token) return;

          for (const t of tags) {
            if (!isRecommendableTag(t.name)) continue;
            const low = t.name.toLowerCase();
            const prev = aggMap.get(low);
            if (prev) { prev.totalUsers += t.count; prev.itemCount += 1; }
            else aggMap.set(low, { name: t.name, totalUsers: t.count, itemCount: 1 });
          }
          doneCount++;
          commonTagState.tags = computeCommonTagsFromAgg(aggMap);
          renderCommonChips(commonTagState.tags);
          const pEl = progressEl();
          if (pEl) pEl.textContent = '常用标签收集 ' + doneCount + '/' + ids.length;
        }
      };

      const workerCount = Math.min(COMMON_FETCH_CONCURRENCY, ids.length);
      const workers = [];
      for (let k = 0; k < workerCount; k++) workers.push(worker());
      await Promise.all(workers);

      if (myToken !== commonTagState.token) return;
      commonTagState.running = false;
      if (commonTagState.tags.length) writeCommonTagsCache(cacheKey, commonTagState.tags);
      const pEl = progressEl();
      if (pEl) pEl.textContent = '';
    })().catch(() => {
      if (myToken === commonTagState.token) {
        commonTagState.running = false;
        const pEl = progressEl();
        if (pEl) pEl.textContent = '';
      }
    });
  }

  // ==================== 我的标签（网站对该用户定义/记录的个人标签，与网站收藏框「我的标签」对应） ====================
  const MY_TAGS_MAX = 48;
  const MY_TAGS_CACHE_KEY = 'bgmBatchOrganizer.myTags.v1';
  const MY_TAGS_REFRESH_INTERVAL = 5 * 60 * 1000;
  const MY_TAGS_API_MAX_PAGES = 30;
  const myTagState = { token: 0, tags: [], running: false, loadedAt: 0, username: '' };

  function renderMyChips(list) {
    const box = document.getElementById(NS + '-my-chips');
    if (!box) return;
    box.innerHTML = '';
    for (const t of (list || [])) {
      if (isRecommendableTag(t)) box.appendChild(buildTagChip(t));
    }
  }

  function mergeUniqueTagNames(listOfLists, maxCount) {
    const out = [];
    const seen = new Set();
    for (const arr of listOfLists) {
      for (const raw of (arr || [])) {
        const t = String(raw || '').trim();
        if (!isRecommendableTag(t)) continue;
        const low = t.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        out.push(t);
        if (out.length >= maxCount) return out;
      }
    }
    return out;
  }

  function isOwnCollectionListPage() {
    const m = location.pathname.match(/^\/(?:anime|book|game|music|real)\/list\/([^/]+)/);
    if (!m) return false;
    const me = getCurrentUsername();
    if (!me) return false;
    let listUser = m[1];
    try { listUser = decodeURIComponent(m[1]); } catch (_) {}
    return listUser.toLowerCase() === me.toLowerCase();
  }

  // 读取当前页侧栏原生 #userTagList（网站展示的用户个人标签列表）；仅当前登录用户自己的列表页才采集
  function collectSidebarMyTags() {
    if (!isLoggedIn()) return [];
    if (isCollectionListPage() && !isOwnCollectionListPage()) return [];
    const out = [];
    document.querySelectorAll('#userTagList a.l, #userTagList a').forEach((a) => {
      if (a.closest && a.closest('#' + NS + '-panel-root')) return;
      const p = parseTagLink(a);
      if (p && isRecommendableTag(p.name)) out.push(p.name);
    });
    return mergeUniqueTagNames([out], MY_TAGS_MAX);
  }

  function readCachedMyTags(username) {
    try {
      if (!username) return [];
      const raw = window.localStorage ? localStorage.getItem(MY_TAGS_CACHE_KEY) : null;
      if (!raw) return [];
      const obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.tags)) return [];
      if (String(obj.username || '') !== String(username || '')) return [];
      return obj.tags.filter(isRecommendableTag);
    } catch (_) { return []; }
  }

  function writeCachedMyTags(username, tags) {
    try {
      if (!window.localStorage) return;
      localStorage.setItem(MY_TAGS_CACHE_KEY, JSON.stringify({
        username: username || '', tags: tags, updatedAt: Date.now()
      }));
    } catch (_) {}
  }

  // 解析网站原生收藏编辑弹窗（/update/{id}）：从「我的标签」标题出发找相邻/后续 .tagList，不依赖数组下标对齐
  function findMyTagsList(doc) {
    const lists = Array.from(doc.querySelectorAll('div.tagList, ul.tagList, .tagList'));
    if (!lists.length) return null;
    for (const list of lists) {
      const tip = list.querySelector('.tip_j');
      if (tip && (tip.textContent || '').indexOf('我的标签') !== -1) return list;
    }
    const tips = Array.from(doc.querySelectorAll('.tip_j.ll, .tip_j'));
    for (const tip of tips) {
      if ((tip.textContent || '').indexOf('我的标签') === -1) continue;
      // 1) 标题与列表为兄弟：取其后第一个 .tagList（或包含 .tagList 的容器）
      let sib = tip.nextElementSibling;
      for (let guard = 0; sib && guard < 6; guard++) {
        if (sib.matches && sib.matches('.tagList')) return sib;
        const inner = sib.querySelector ? sib.querySelector('.tagList') : null;
        if (inner) return inner;
        sib = sib.nextElementSibling;
      }
      // 2) 标题在某容器内，列表在同一父容器/上级容器内：取最后（网站顺序「常用标签」在前、「我的标签」在后）
      let parent = tip.parentElement;
      for (let guard = 0; parent && guard < 4; guard++) {
        const candidates = Array.from(parent.querySelectorAll('.tagList'));
        if (candidates.length) return candidates[candidates.length - 1];
        parent = parent.parentElement;
      }
      // 3) 兜底：文档里正好有两个列表时取最后一个
      if (lists.length >= 2) return lists[lists.length - 1];
    }
    return null;
  }

  function extractMyTagsFromTagLists(doc) {
    if (!doc) return [];
    const target = findMyTagsList(doc);
    if (!target) return [];

    const anchors = Array.from(target.querySelectorAll('a[data-add-tag]'));
    const useList = anchors.length ? anchors : Array.from(target.querySelectorAll('a'));
    const names = [];
    for (const a of useList) {
      const dt = (a.getAttribute('data-add-tag') || '').trim();
      if (dt && isRecommendableTag(dt)) { names.push(dt); continue; }
      const p = parseTagLink(a);
      if (p && isRecommendableTag(p.name)) names.push(p.name);
    }
    return mergeUniqueTagNames([names], MY_TAGS_MAX);
  }

  // 网站本身给用户使用的标签操作界面：同源请求收藏编辑弹窗 /update/{id}
  async function fetchMyTagsFromUpdateDialog(firstId) {
    if (!firstId || typeof window.fetch !== 'function') return [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 10000);
    try {
      const resp = await window.fetch('/update/' + encodeURIComponent(firstId) + '?TB_iframe=true&bgm_bo_tags=1', {
        method: 'GET',
        credentials: 'same-origin',
        signal: ctrl.signal,
        headers: { 'Accept': 'text/html' }
      });
      clearTimeout(timer);
      if (!resp.ok) return [];
      const html = await resp.text();
      if (!html || html.indexOf('tagList') === -1) return [];
      const Parser = window.DOMParser || DOMParser;
      const doc = new Parser().parseFromString(html, 'text/html');
      return extractMyTagsFromTagLists(doc);
    } catch (_) {
      clearTimeout(timer);
      return [];
    }
  }

  // 官方收藏接口：分页读取该用户收藏条目里的个人 tags 数组并按使用频次降序汇总
  async function fetchMyTagsFromApi(username) {
    if (!username || typeof window.fetch !== 'function') return [];
    const freq = new Map();
    const limit = 100;
    for (let page = 0; page < MY_TAGS_API_MAX_PAGES; page++) {
      const offset = page * limit;
      let data = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 10000);
        try {
          const resp = await window.fetch('https://api.bgm.tv/v0/users/' + encodeURIComponent(username) + '/collections?limit=' + limit + '&offset=' + offset, {
            method: 'GET',
            credentials: 'omit',
            signal: ctrl.signal,
            headers: { 'Accept': 'application/json' }
          });
          clearTimeout(timer);
          if (resp.status === 429 || resp.status >= 500) {
            if (attempt < 2) await sleep(1500 * attempt);
            continue;
          }
          if (!resp.ok) { data = null; break; }
          data = await resp.json();
          break;
        } catch (_) {
          clearTimeout(timer);
          if (attempt < 2) await sleep(600);
        }
      }
      if (!data || !Array.isArray(data.data)) break;
      const items = data.data;
      for (const item of items) {
        const tags = item && Array.isArray(item.tags) ? item.tags : [];
        const itemSeen = new Set();
        for (const t of tags) {
          const s = String(t || '').trim();
          if (!isRecommendableTag(s)) continue;
          const low = s.toLowerCase();
          if (itemSeen.has(low)) continue;
          itemSeen.add(low);
          const rec = freq.get(low);
          if (rec) rec.count += 1;
          else freq.set(low, { name: s, count: 1 });
        }
      }
      const total = typeof data.total === 'number' ? data.total : null;
      if (items.length < limit) break;
      if (total != null && offset + items.length >= total) break;
      if (page < MY_TAGS_API_MAX_PAGES - 1) await sleep(120);
    }
    return Array.from(freq.values()).sort((a, b) => b.count - a.count).map((x) => x.name);
  }

  function getEffectiveUsername() {
    let username = getCurrentUsername();
    if (!username && isLoggedIn()) {
      const m = String(window.location && window.location.pathname || '').match(/\/list\/([^/?#]+)\//);
      if (m) { try { username = decodeURIComponent(m[1]); } catch (_) { username = m[1]; } }
    }
    return username;
  }

  // 第二行「我的标签」：优先网站原生弹窗「我的标签」顺序，再按官方接口个人标签频次与侧栏个人标签补充
  function ensureMyTagsCollect(force) {
    const box = document.getElementById(NS + '-my-chips');
    if (!box) return;

    const username = getEffectiveUsername();
    if (myTagState.username !== username) {
      myTagState.tags = [];
      myTagState.loadedAt = 0;
      myTagState.username = username;
    }
    const sidebarTags = collectSidebarMyTags();
    const cachedTags = readCachedMyTags(username);
    if (!force && myTagState.tags.length) {
      renderMyChips(myTagState.tags);
    } else {
      const initial = mergeUniqueTagNames([cachedTags, sidebarTags], MY_TAGS_MAX);
      if (initial.length) renderMyChips(initial);
    }

    if (typeof window.fetch !== 'function') return;
    if (myTagState.running && !force) return;
    if (!force && myTagState.loadedAt && (Date.now() - myTagState.loadedAt) < MY_TAGS_REFRESH_INTERVAL && myTagState.tags.length) return;

    const ids = getPageSubjectIds();
    const firstId = ids.length ? ids[0] : '';
    const progressEl = () => document.getElementById(NS + '-my-progress');

    const myToken = ++myTagState.token;
    myTagState.running = true;

    let dialogTags = [];
    let apiTags = [];
    let remaining = 2;
    let finished = false;

    const finish = () => {
      if (myToken !== myTagState.token) return;
      const merged = mergeUniqueTagNames([dialogTags, apiTags, sidebarTags, myTagState.tags], MY_TAGS_MAX);
      if (merged.length) {
        myTagState.tags = merged;
        renderMyChips(merged);
        writeCachedMyTags(username, merged);
      }
      remaining--;
      if (remaining > 0) return;
      finished = true;
      myTagState.running = false;
      myTagState.loadedAt = Date.now();
      const pEl = progressEl();
      if (pEl) {
        if (!merged.length) pEl.textContent = username ? '暂未获取到我的标签（登录 Bangumi 后自动同步）' : '登录后可同步我的标签';
        else pEl.textContent = '';
      }
    };

    Promise.all([
      fetchMyTagsFromUpdateDialog(firstId).then((tags) => { dialogTags = tags || []; finish(); }, () => finish()),
      fetchMyTagsFromApi(username).then((tags) => { apiTags = tags || []; finish(); }, () => finish())
    ]).catch(() => {
      if (myToken === myTagState.token) myTagState.running = false;
    });
  }

  // 面板打开时同时刷新「常用标签」与「我的标签」两行
  function renderChips() {
    ensureCommonTagsCollect(false);
    ensureMyTagsCollect(false);
  }

  function renderSelectedList() {
    const box = document.getElementById(NS + '-sel-box');
    if (!box) return;
    const kwEl = document.getElementById(NS + '-sel-search');
    const kw = kwEl ? kwEl.value.trim().toLowerCase() : '';
    const all = Array.from(selectedMap.values()).filter((it) => !kw || it.title.toLowerCase().includes(kw));

    updateStatusButtonsText();

    const show = all.slice(0, panelState.listRenderLimit);
    const frag = document.createDocumentFragment();
    if (!all.length) {
      box.innerHTML = '';
      if (selectedMap.size !== 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding:14px;text-align:center;color:#999;font-size:12px;';
        empty.textContent = '没有符合搜索词的已选条目。';
        box.appendChild(empty);
      }
    } else {
      for (const it of show) {
        const row = document.createElement('div');
        row.className = NS + '-sel-row';
        const st = runner.statusMap.get(it.id);
        const stCls = st ? (st.state === 'ok' ? 'ok' : st.state === 'fail' ? 'fail' : st.state === 'run' ? 'run' : '') : '';
        const stTxt = st ? escapeHtml(st.text.slice(0, 24)) : '已勾选';
        row.innerHTML = `
          <span class="${NS}-type-tag">${escapeHtml(typeBadgeText(it.typeId))}</span>
          <a href="${escapeHtml(it.href)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</a>
          <span class="${NS}-row-st ${stCls}" title="${st ? escapeHtml(st.text) : ''}">${stTxt}</span>
          <button type="button" class="${NS}-btn" style="padding:0 7px;font-size:11px;line-height:20px;" title="取消勾选此条目">×</button>
        `;
        row.querySelector('button').addEventListener('click', () => {
          selectedMap.delete(it.id);
          syncAllSelectionUI();
        });
        frag.appendChild(row);
      }
      box.innerHTML = '';
      box.appendChild(frag);
    }

    const sum = document.getElementById(NS + '-sel-summary');
    if (sum) {
      sum.textContent = `已勾选共 ${selectedMap.size} 项` +
        (kw ? `（搜索筛选出 ${all.length} 项）` : '') +
        (all.length > panelState.listRenderLimit ? `（仅预览前 ${panelState.listRenderLimit} 项，批量执行不受预览限制，仍处理全部 ${selectedMap.size} 项）` : '');
    }
  }

  function openPanel() {
    buildPanelDOM();
    const root = document.getElementById(NS + '-panel-root');
    const shade = document.getElementById(NS + '-shade');
    root.style.display = 'block';
    shade.style.display = 'none'; // 不用全屏遮罩挡住页面勾选，方便用户开着面板边勾边操作！
    const modal = document.getElementById(NS + '-modal');
    modal.style.display = 'flex';
    panelState.open = true;
    panelState.minimized = false;
    document.getElementById(NS + '-mini-bubble').style.display = 'none';

    // 默认浮在右上角偏中位置，不挡中间列表（首次默认居中靠上即可，用户可拖动）
    loadDefaultPanelFormValues();
    renderChips();
    renderSelectedList();
    updateProgressUI();
    setControlsRunningState();
  }

  function minimizePanel(restoreToCenter) {
    const modal = document.getElementById(NS + '-modal');
    const root = document.getElementById(NS + '-panel-root');
    if (!modal || !root) return;
    modal.style.display = 'none';
    root.style.display = 'none';
    panelState.minimized = true;
    const mini = document.getElementById(NS + '-mini-bubble');
    if (mini) mini.style.display = 'block';
    updateMiniBubble();
  }

  function restorePanel() {
    openPanel();
  }

  function closePanel() {
    if (runner.running) {
      minimizePanel(false);
      return;
    }
    const root = document.getElementById(NS + '-panel-root');
    const shade = document.getElementById(NS + '-shade');
    if (root) root.style.display = 'none';
    if (shade) shade.style.display = 'none';
    panelState.open = false;
    panelState.minimized = false;
    const mini = document.getElementById(NS + '-mini-bubble');
    if (mini) mini.style.display = 'none';
  }

  function updateMiniBubble() {
    const mini = document.getElementById(NS + '-mini-bubble');
    if (!mini) return;
    if (runner.running) {
      mini.textContent = `⏳ 批量整理中：${runner.done}/${runner.total}（成功 ${runner.success}）点击展开`;
    } else {
      mini.textContent = `批量整理面板（已选 ${selectedMap.size}）点击展开`;
    }
  }

  function setControlsRunningState() {
    const $ = (id) => document.getElementById(NS + '-' + id);
    const running = runner.running;
    ['status-grid', 'run-params', 'cfg-tagmode', 'cfg-tags', 'cfg-rating', 'cfg-privacy', 'cfg-commentmode', 'cfg-execmode'].forEach((key) => {
      const el = $(key);
      if (!el) return;
      if (el.id === NS + '-status-grid') {
        el.querySelectorAll('button').forEach((b) => { b.disabled = running; });
      } else {
        el.disabled = running;
      }
    });
    syncExecModeUI();
    const pauseBtn = $('btn-pause');
    const stopBtn = $('btn-stop');
    if (pauseBtn) {
      pauseBtn.disabled = !running;
      pauseBtn.textContent = runner.paused ? '▶ 继续' : '⏸ 暂停';
    }
    if (stopBtn) stopBtn.disabled = !running;
    updateMiniBubble();
  }

  function updateProgressUI(forceText) {
    const bar = document.getElementById(NS + '-prog-bar');
    const text = document.getElementById(NS + '-prog-text');
    const pct = runner.total > 0 ? Math.round((runner.done / runner.total) * 100) : 0;
    if (bar) bar.style.width = pct + '%';
    if (text) {
      const activeArr = Array.from(runner.activeTitles);
      const currentText = activeArr.length <= 1
        ? (activeArr[0] || runner.currentTitle || '调度中…')
        : activeArr.slice(0, 2).join('、') + (activeArr.length > 2 ? ` 等 ${activeArr.length} 条并行` : '');
      text.textContent = (runner.running
        ? `进度：${runner.done} / ${runner.total}（${pct}%） · 成功 ${runner.success} · 失败 ${runner.failed} · 跳过 ${runner.skipped} ｜ 当前：${currentText}`
        : runner.done > 0
          ? `已完成：成功 ${runner.success} · 失败 ${runner.failed} · 跳过 ${runner.skipped}（共 ${runner.total}）`
          : `已勾选 ${selectedMap.size} 项 · 尚未开始执行`) + (forceText ? ' ｜ ' + forceText : '');
    }
    updateMiniBubble();
  }

  function addLog(line, cls) {
    const box = document.getElementById(NS + '-log-box');
    if (!box) return;
    const div = document.createElement('div');
    if (cls) div.className = 'l-' + cls;
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    div.textContent = `[${ts}] ${line}`;
    box.appendChild(div);
    // 限制日志 DOM 节点数避免无限增长
    while (box.children.length > 1500) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }

  function exportLogs() {
    const box = document.getElementById(NS + '-log-box');
    const text = box ? Array.from(box.children).map((d) => d.textContent).join('\n') : '';
    if (!text) {
      toast('暂无日志可导出');
      return;
    }
    const blob = new Blob(['﻿' + text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bangumi-batch-organizer-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ========================= 动态监听与初始化 ========================= */

  function isSelfNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id && String(node.id).startsWith(NS)) return true;
    if (node.classList) {
      for (const c of node.classList) {
        if (c && c.startsWith(NS)) return true;
      }
    }
    if (node.closest && node.closest(`#${NS}-panel-root, .${NS}-toolbar, #${NS}-toast-box, #${NS}-mini-bubble`)) return true;
    return false;
  }

  function startMutationObserver() {
    let timer = null;
    const observer = new MutationObserver((mutations) => {
      let hasRelevant = false;
      for (const m of mutations) {
        // 过滤我们自己的节点变动与属性变动，防止死循环
        if (m.type === 'attributes') continue;
        const added = Array.from(m.addedNodes || []);
        const removed = Array.from(m.removedNodes || []);
        const meaningfulAdd = added.filter((n) => n.nodeType === 1 && !isSelfNode(n));
        // 如果移除的节点里包含页面 item 或整个列表，也需要重扫
        const meaningfulRemove = removed.some((n) => n.nodeType === 1 && !isSelfNode(n) && (n.id === 'browserItemList' || n.id === 'indexCatBox' || (n.matches && (n.matches('li[id^="item_"]') || n.querySelector && n.querySelector('li[id^="item_"]')))));
        if (meaningfulAdd.length || meaningfulRemove) {
          hasRelevant = true;
          break;
        }
      }
      if (!hasRelevant) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        placeEntryButton();
        placeToolbar();
        ensureItemCheckboxes();
      }, 250);
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  function boot() {
    if (!isSupportedListPage()) return;
    injectStyles();
    placeEntryButton();
    placeToolbar();
    ensureItemCheckboxes();
    installPageClickDelegation();
    startMutationObserver();

    // 兜底定时器（低频，确保收藏目录按钮异步出现或 Ajax 导航后仍能正确定位）
    setInterval(() => {
      if (document.hidden) return;
      if (!isSupportedListPage()) return;
      placeEntryButton();
      ensureItemCheckboxes();
    }, 3000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 300), { once: true });
  } else {
    setTimeout(boot, 300);
  }
})();
