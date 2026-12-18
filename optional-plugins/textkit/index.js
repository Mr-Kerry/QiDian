'use strict';

const qidian = window.qidian;
const kit = window.textkit;

const MODES = [
  { code: 'json', title: 'JSON 工具', desc: '格式化、压缩并校验 JSON', hint: '{"name":"启点","plugins":["screenshot","textkit"]}' },
  { code: 'base64', title: 'Base64', desc: 'UTF-8 安全的 Base64 编码 / 解码', hint: 'Hello, 启点 你好' },
  { code: 'url', title: 'URL 编解码', desc: 'encodeURIComponent / decodeURIComponent', hint: 'https://example.com/搜索?q=启点' },
  { code: 'timestamp', title: '时间戳', desc: 'Unix 秒 / 毫秒与本地时间互转', hint: '1762349432' },
  { code: 'hash', title: '哈希计算', desc: 'MD5 / SHA-1 / SHA-256 / SHA-512', hint: '需要计算哈希的文本' },
  { code: 'case', title: '命名转换', desc: '大小写、驼峰、下划线与短横线', hint: 'hello world example' },
  { code: 'count', title: '文本统计', desc: '字符、单词、行数与 UTF-8 字节数', hint: '粘贴一段需要统计的文本' },
];

const state = { mode: 'json', reverse: false, compact: false };

const els = {
  nav: document.getElementById('nav'),
  title: document.getElementById('title'),
  desc: document.getElementById('desc'),
  status: document.getElementById('status'),
  input: document.getElementById('input'),
  output: document.getElementById('output'),
  inMeta: document.getElementById('inMeta'),
  copy: document.getElementById('copyBtn'),
  swap: document.getElementById('swapBtn'),
  clear: document.getElementById('clearBtn'),
  run: document.getElementById('runBtn'),
};

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = `status ${kind}`;
}

function renderNav() {
  els.nav.innerHTML = MODES.map((mode) => `
    <button class="nav-item ${mode.code === state.mode ? 'active' : ''}" data-code="${mode.code}">
      <b>${mode.title}</b><span>${mode.desc}</span>
    </button>`).join('');
}

function setMode(code, payload) {
  const mode = MODES.find((m) => m.code === code) || MODES[0];
  state.mode = mode.code;
  state.reverse = false;
  els.title.textContent = mode.title;
  els.desc.textContent = mode.desc;
  els.input.placeholder = mode.hint;
  els.output.placeholder = '处理结果会显示在这里';
  els.swap.classList.toggle('hidden', !['base64', 'url', 'json'].includes(mode.code));
  if (typeof payload === 'string' && payload.trim()) els.input.value = payload;
  renderNav();
  process();
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUtf8(text) {
  const binary = atob(text.replace(/\s+/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function fmtLocal(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function splitWords(text) {
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function process() {
  const raw = els.input.value;
  els.inMeta.textContent = `${raw.length} 字符`;
  if (!raw.trim()) {
    els.output.value = '';
    setStatus('就绪');
    return;
  }
  try {
    let out = '';
    switch (state.mode) {
      case 'json': {
        const parsed = JSON.parse(raw);
        const compact = state.compact;
        out = JSON.stringify(parsed, null, compact ? 0 : 2);
        setStatus(compact ? '已压缩' : '格式化成功', 'ok');
        break;
      }
      case 'base64': {
        out = state.reverse ? base64ToUtf8(raw) : utf8ToBase64(raw);
        setStatus(state.reverse ? '已解码' : '已编码', 'ok');
        break;
      }
      case 'url': {
        out = state.reverse ? decodeURIComponent(raw) : encodeURIComponent(raw);
        setStatus(state.reverse ? '已解码' : '已编码', 'ok');
        break;
      }
      case 'timestamp': {
        const text = raw.trim();
        let date = null;
        if (/^\d{10}$/.test(text)) date = new Date(Number(text) * 1000);
        else if (/^\d{13}$/.test(text)) date = new Date(Number(text));
        else date = new Date(text);
        if (Number.isNaN(date.getTime())) throw new Error('无法识别的日期或时间戳');
        const diff = Date.now() - date.getTime();
        out = [
          `本地时间   ${fmtLocal(date)}`,
          `ISO 8601   ${date.toISOString()}`,
          `Unix 秒    ${Math.floor(date.getTime() / 1000)}`,
          `Unix 毫秒  ${date.getTime()}`,
          `相对时间   ${relative(diff)}`,
        ].join('\n');
        setStatus('转换成功', 'ok');
        break;
      }
      case 'hash': {
        out = kit.algorithms.map((algo) => `${algo.toUpperCase().padEnd(8)} ${kit.hash(algo, raw)}`).join('\n');
        setStatus('计算完成', 'ok');
        break;
      }
      case 'case': {
        const words = splitWords(raw);
        const title = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
        const camel = words.map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join('');
        const pascal = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join('');
        out = [
          `UPPER      ${raw.toUpperCase()}`,
          `lower      ${raw.toLowerCase()}`,
          `Title Case ${title}`,
          `camelCase  ${camel}`,
          `PascalCase ${pascal}`,
          `snake_case ${words.map((w) => w.toLowerCase()).join('_')}`,
          `kebab-case ${words.map((w) => w.toLowerCase()).join('-')}`,
        ].join('\n');
        setStatus('转换完成', 'ok');
        break;
      }
      case 'count': {
        const cjk = (raw.match(/[\u4e00-\u9fa5]/g) || []).length;
        const words = (raw.match(/[A-Za-z0-9_]+/g) || []).length + cjk;
        const bytes = new TextEncoder().encode(raw).length;
        out = [
          `字符数（含空格）  ${raw.length}`,
          `字符数（不含空白）${raw.replace(/\s/g, '').length}`,
          `单词 / 汉字数     ${words}`,
          `行数              ${raw.split(/\r\n|\r|\n/).length}`,
          `UTF-8 字节数      ${bytes}`,
          `汉字数            ${cjk}`,
        ].join('\n');
        setStatus('统计完成', 'ok');
        break;
      }
      default:
        throw new Error('未知模式');
    }
    els.output.value = out;
  } catch (err) {
    els.output.value = `处理失败：${err.message}`;
    setStatus('处理失败', 'err');
  }
}

function relative(diff) {
  const abs = Math.abs(diff);
  const units = [
    [86400000, '天'], [3600000, '小时'], [60000, '分钟'], [1000, '秒'],
  ];
  for (const [ms, name] of units) {
    if (abs >= ms) {
      const n = Math.floor(abs / ms);
      return diff >= 0 ? `${n} ${name}前` : `${n} ${name}后`;
    }
  }
  return '刚刚';
}

let timer = null;
els.input.addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(process, 130);
});

els.nav.addEventListener('click', (event) => {
  const button = event.target.closest('[data-code]');
  if (!button) return;
  setMode(button.dataset.code, '');
});

els.swap.addEventListener('click', () => {
  state.reverse = !state.reverse;
  if (state.mode === 'json') {
    state.compact = !state.compact;
    setStatus(state.compact ? '压缩模式' : '格式化模式');
  }
  process();
});

els.copy.addEventListener('click', () => {
  if (!els.output.value) return;
  qidian.copyText(els.output.value);
  setStatus('已复制到剪贴板', 'ok');
});

els.clear.addEventListener('click', () => {
  els.input.value = '';
  els.output.value = '';
  els.inMeta.textContent = '0 字符';
  setStatus('就绪');
  els.input.focus();
});

els.run.addEventListener('click', process);

setMode('json');

qidian.onPluginEnter((action) => {
  setMode(action && action.code ? action.code : 'json', action ? action.payload : '');
});
