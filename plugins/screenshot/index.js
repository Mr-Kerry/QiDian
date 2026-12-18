'use strict';

const host = window.screenshot;
const qidian = window.qidian;
let busy = false;

async function start() {
  if (busy) return;
  busy = true;
  try {
    await host.begin();
  } catch (err) {
    console.error('[screenshot]', err && err.message ? err.message : err);
  } finally {
    busy = false;
    setTimeout(() => {
      try { qidian.outPlugin(); } catch (_) { /* ignore */ }
    }, 30);
  }
}

qidian.onPluginEnter(() => { start(); });
qidian.onPluginOut(() => { busy = false; });
