'use strict';

const path = require('path');
const { spawn } = require('child_process');

let electronPath;
try {
  electronPath = require('electron');
} catch (err) {
  console.error('未找到 electron，请先运行 npm install');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = ['.', ...process.argv.slice(2)];
const child = spawn(electronPath, args, {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
  env,
  windowsHide: false,
});

child.on('close', (code, signal) => {
  if (signal) {
    console.error(`Electron 被信号终止: ${signal}`);
    process.exit(1);
  }
  process.exit(code == null ? 1 : code);
});

child.on('error', (err) => {
  console.error('启动 Electron 失败:', err.message);
  process.exit(1);
});
