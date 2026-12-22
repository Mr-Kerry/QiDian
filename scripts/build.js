'use strict';

const path = require('path');
const { spawn } = require('child_process');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const builderCli = path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js');
const args = process.argv.slice(2);
if (!args.length) args.push('--win', '--x64');

const child = spawn(process.execPath, [builderCli, ...args], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
  env,
});
child.on('error', err => { console.error(err.message); process.exit(1); });
child.on('close', (code) => process.exit(code == null ? 1 : code));
