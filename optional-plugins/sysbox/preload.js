'use strict';

const { execFile, spawn } = require('child_process');
const { clipboard } = require('electron');

function launch(exe, args = []) {
  try {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: exe === 'cmd.exe' });
    return new Promise(resolve => {
      child.once('error', err => resolve({ ok: false, error: err.message }));
      child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function openUri(uri) {
  return launch('cmd.exe', ['/c', 'start', '', uri]);
}

const ACTIONS = {
  lock: {
    title: '锁定屏幕',
    desc: '立即锁定当前 Windows 会话',
    icon: 'lock',
    run: () => launch('rundll32.exe', ['user32.dll,LockWorkStation']),
  },
  taskmgr: {
    title: '任务管理器',
    desc: '查看进程、性能与启动项',
    icon: 'task',
    run: () => launch('taskmgr.exe'),
  },
  recycle: {
    title: '回收站',
    desc: '打开回收站并清理文件',
    icon: 'trash',
    run: () => launch('explorer.exe', ['shell:RecycleBinFolder']),
  },
  control: {
    title: '控制面板',
    desc: '经典 Windows 控制面板',
    icon: 'sliders',
    run: () => launch('control.exe'),
  },
  settings: {
    title: 'Windows 设置',
    desc: '打开系统设置主页',
    icon: 'settings',
    run: () => openUri('ms-settings:'),
  },
  network: {
    title: '网络设置',
    desc: 'WiFi、以太网与代理设置',
    icon: 'wifi',
    run: () => openUri('ms-settings:network'),
  },
  hosts: {
    title: '编辑 hosts',
    desc: '用记事本打开 hosts（保存可能需要管理员）',
    icon: 'file',
    run: () => launch('notepad.exe', [String.raw`C:\Windows\System32\drivers\etc\hosts`]),
  },
  ip: {
    title: '本机 IP',
    desc: '读取 ipconfig 输出',
    icon: 'network',
    run: () => new Promise((resolve) => {
      execFile('ipconfig', ['/all'], { windowsHide: true, encoding: 'buffer', timeout: 8000 }, (err, stdout) => {
        if (err) resolve({ ok: false, error: err.message });
        else {
          let output;
          try {
            output = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
          } catch (_) {
            try { output = new TextDecoder('gbk', { fatal: false }).decode(stdout); }
            catch (__) { output = stdout.toString('utf8'); }
          }
          resolve({ ok: true, output: output.trim() });
        }
      });
    }),
  },
  clipboard: {
    title: '清空剪贴板',
    desc: '移除当前剪贴板内容',
    icon: 'clipboard',
    run: () => {
      clipboard.clear();
      return { ok: true, message: '剪贴板已清空' };
    },
  },
};

window.sysbox = {
  actions: Object.keys(ACTIONS).map((code) => ({ code, ...ACTIONS[code], run: undefined })),
  async run(code) {
    const action = ACTIONS[code];
    if (!action) return { ok: false, error: `未知操作：${code}` };
    try {
      const result = await action.run();
      return { ok: true, ...result, title: action.title };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  },
};
