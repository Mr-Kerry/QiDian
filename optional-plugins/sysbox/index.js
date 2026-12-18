'use strict';

const api = window.sysbox;
const qidian = window.qidian;

const ICONS = {
  lock: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  task: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h8M8 17h5"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/><path d="M6.5 7l.8 11.3a1.8 1.8 0 0 0 1.8 1.7h5.8a1.8 1.8 0 0 0 1.8-1.7L17.5 7"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M18 6l-1.4 1.4M7.4 16.6 6 18"/>',
  wifi: '<path d="M3.5 9a13 13 0 0 1 17 0"/><path d="M6.5 12.5a8.5 8.5 0 0 1 11 0"/><path d="M9.6 16a4 4 0 0 1 4.8 0"/><circle cx="12" cy="19" r=".8"/>',
  file: '<path d="M6 3.5h7l5 5v12H6z"/><path d="M13 3.5V9h5"/><path d="M9 13h6M9 16.5h6"/>',
  network: '<rect x="3.5" y="4" width="17" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><path d="M7 11h2M11 11h2M15 11h2"/>',
  clipboard: '<rect x="6" y="5" width="12" height="15" rx="2"/><path d="M9.5 5V3.8h5V5"/><path d="M9.5 10h5M9.5 13.5h5"/>',
};

const els = {
  grid: document.getElementById('grid'),
  outputBox: document.getElementById('outputBox'),
  output: document.getElementById('output'),
  status: document.getElementById('status'),
  copy: document.getElementById('copyBtn'),
  closeOutput: document.getElementById('closeOutput'),
};

function iconSvg(name) {
  return `<svg viewBox="0 0 24 24">${ICONS[name] || ICONS.task}</svg>`;
}

function setStatus(text) {
  els.status.textContent = text;
}

function render() {
  els.grid.innerHTML = api.actions.map((action) => `
    <button class="tile" data-code="${action.code}">
      <span class="tile-icon">${iconSvg(action.icon)}</span>
      <span class="tile-text"><b>${action.title}</b><span>${action.desc}</span></span>
    </button>`).join('');
}

async function run(code, auto) {
  const action = api.actions.find((a) => a.code === code);
  if (!action) return;
  setStatus(`正在执行：${action.title}…`);
  const result = await api.run(code);
  if (!result || result.ok === false) {
    setStatus(`失败：${(result && result.error) || '未知错误'}`);
    if (result && result.output) {
      els.output.textContent = result.output;
      els.outputBox.classList.remove('hidden');
    }
    return;
  }
  setStatus(`已执行：${action.title}`);
  if (result.output) {
    els.output.textContent = result.output;
    els.outputBox.classList.remove('hidden');
    return;
  }
  if (auto) setTimeout(() => qidian.outPlugin(), 500);
}

els.grid.addEventListener('click', (event) => {
  const tile = event.target.closest('[data-code]');
  if (!tile) return;
  run(tile.dataset.code, true);
});

els.copy.addEventListener('click', () => {
  if (!els.output.textContent) return;
  qidian.copyText(els.output.textContent);
  setStatus('结果已复制');
});

els.closeOutput.addEventListener('click', () => els.outputBox.classList.add('hidden'));

qidian.onPluginEnter((action) => {
  if (action && action.code) run(action.code, true);
});

render();
