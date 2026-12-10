import { spawn } from 'node:child_process';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Start the workspace with npm run launch.');

for (const args of [['ci', '--no-audit', '--no-fund'], ['run', 'build'], ['start']]) {
  const status = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npm, ...args], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  if (status !== 0) {
    process.exitCode = status ?? 1;
    break;
  }
}
