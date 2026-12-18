'use strict';

const { pinyin } = require('pinyin-pro');

const cache = new Map();

/**
 * 为中文名称生成拼音索引：
 * - full: weixin
 * - initials: wx
 * 英文/数字保持原样，便于和中文混排名称一起搜索。
 */
function pinyinIndex(text) {
  const source = String(text || '');
  if (!source) return { full: '', initials: '' };
  if (cache.has(source)) return cache.get(source);
  let full = '';
  let initials = '';
  try {
    const parts = pinyin(source, { toneType: 'none', type: 'array' });
    full = parts.join('').toLowerCase().replace(/[^a-z0-9]/g, '');
    const firsts = pinyin(source, { pattern: 'first', toneType: 'none', type: 'array' });
    initials = firsts.join('').toLowerCase().replace(/[^a-z0-9]/g, '');
  } catch (_) {
    full = source.toLowerCase().replace(/[^a-z0-9]/g, '');
    initials = full;
  }
  const result = { full, initials };
  cache.set(source, result);
  return result;
}

module.exports = { pinyinIndex };
