'use strict';

const image = document.getElementById('image');
const text = document.getElementById('text');
const meta = document.getElementById('meta');
const copyBtn = document.getElementById('copyBtn');
const closeTop = document.getElementById('closeTop');
const closeBtn = document.getElementById('closeBtn');

window.pinOcr.onInit((data) => {
  if (data && data.dataURL) image.src = data.dataURL;
});

window.pinOcr.onResult((result) => {
  const value = String((result && result.text) || '');
  text.value = value;
  copyBtn.disabled = !value;
  const lines = result && result.lines ? result.lines.length : 0;
  const ms = result && result.ms ? ` · ${result.ms} ms` : '';
  const filtered = result && result.filtered ? ` · 忽略 ${result.filtered} 个图标/符号` : '';
  meta.textContent = `本地 Windows OCR · ${value.length} 字符 · ${lines} 行${ms}${filtered}`;
  if (!value) text.placeholder = '未识别到文字';
  text.focus();
});

window.pinOcr.onError((message) => {
  meta.textContent = '识别失败';
  text.placeholder = `OCR 失败：${message}`;
  copyBtn.disabled = true;
});

copyBtn.addEventListener('click', () => window.pinOcr.copy(text.value));
closeTop.addEventListener('click', () => window.pinOcr.close());
closeBtn.addEventListener('click', () => window.pinOcr.close());
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.pinOcr.close();
});
