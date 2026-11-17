import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = resolve(import.meta.dir, '../../..'), output = resolve(root, 'output/task-006');
if (resolve(process.cwd()) !== root || new URL(process.env.DATABASE_URL ?? '').pathname !== '/omnihub_task006_dev' || new URL(process.env.TEST_DATABASE_URL ?? '').pathname !== '/omnihub_task006_test_db') throw new Error('Dedicated TASK006 verification environment required.');
await mkdir(output, { recursive: true });
const results: { command: string; exit: number; durationMs: number; log: string }[] = [];
for (const [name, args] of [
  ['install', ['install']], ['typecheck', ['run', 'typecheck']], ['bun-test', ['test']],
  ['build-web', ['--filter', 'web-dashboard', 'build']], ['test-web', ['run', 'test:web']],
  ['build-ui', ['run', 'build:ui']], ['test-ui', ['run', 'test:ui']],
] as const) {
  const start = performance.now(), child = Bun.spawn([process.execPath, ...args], { cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const log = `${name}-final.txt`;
  await Bun.write(resolve(output, log), `${stdout}\n${stderr}`);
  results.push({ command: `bun ${args.join(' ')}`, exit, durationMs: performance.now() - start, log });
  await Bun.write(resolve(output, 'verification.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  console.log(JSON.stringify(results.at(-1)));
  if (exit !== 0) { console.error(`${name} failed; inspect ${log}.`); process.exit(exit); }
}
