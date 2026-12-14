import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Captures the real Electron app into docs/screenshots. The spec is excluded
// from `npm run test:e2e` unless SKILLSHELF_CAPTURE_SCREENSHOTS=1 is set.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env, SKILLSHELF_CAPTURE_SCREENSHOTS: '1' };
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', 'tests/e2e/screenshots.spec.ts'],
  { cwd: root, env, stdio: 'inherit' },
);

process.exit(result.status ?? 1);
