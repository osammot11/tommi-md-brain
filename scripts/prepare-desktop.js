import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') throw new Error('La versione desktop richiede macOS.');
const root = fileURLToPath(new URL('..', import.meta.url));
const target = execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim();
const arch = { 'aarch64-apple-darwin': 'arm64', 'x86_64-apple-darwin': 'x86_64' }[target];
const node = process.execPath;
const architectures = execFileSync('lipo', ['-archs', node], { encoding: 'utf8' }).trim().split(/\s+/);
if (!arch || !architectures.includes(arch)) throw new Error('Node.js e Rust devono supportare la stessa architettura Mac.');
const output = join(root, 'src-tauri', 'binaries', 'brain-node');
const entitlements = join(root, 'src-tauri', 'brain-node.entitlements.plist');
const temporary = `${output}.tmp`;
mkdirSync(dirname(output), { recursive: true });
try {
  if (architectures.length > 1) execFileSync('lipo', [node, '-thin', arch, '-output', temporary]);
  else copyFileSync(node, temporary);
  chmodSync(temporary, 0o755);
  execFileSync('/usr/bin/codesign', [
    '--force', '--sign', '-', '--options', 'runtime', '--identifier', 'com.produceavalue.tommi-brain.node',
    '--entitlements', entitlements, temporary
  ], { stdio: 'inherit' });
  // A version check exits before Node initializes V8.
  execFileSync(temporary, ['-e', 'void 0'], { stdio: 'inherit', env: {} });
  renameSync(temporary, output);
} finally {
  rmSync(temporary, { force: true });
}
