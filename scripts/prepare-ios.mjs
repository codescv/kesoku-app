#!/usr/bin/env node
// Prepare apps/ios/WebBundle/ for building apps/ios/Kesoku.xcodeproj in Xcode:
//   1. Build @kesoku/client (unless --skip-build is passed).
//   2. Copy apps/client/dist/ to apps/ios/WebBundle/www/, excluding web-only Firebase lazy chunks
//      (assets/index.esm-*.js) and any native-bridge.js.
//   3. Copy Capacitor's native-bridge.js from @capacitor/ios to apps/ios/WebBundle/native-bridge.js.
//   4. Ensure every .js/.mjs file starts with /* clang-format off */.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

const GUARD = '/* clang-format off */\n';
const root = new URL('..', import.meta.url).pathname;
const skipBuild = process.argv.includes('--skip-build');

const clientDir = join(root, 'apps/client');
const distDir = join(clientDir, 'dist');
const webBundleDir = join(root, 'apps/ios/WebBundle');
const wwwDir = join(webBundleDir, 'www');
const bridgeSrc = join(
  clientDir,
  'node_modules/@capacitor/ios/Capacitor/Capacitor/assets/native-bridge.js',
);
const bridgeDst = join(webBundleDir, 'native-bridge.js');

if (!skipBuild) {
  execFileSync('pnpm', ['--filter', '@kesoku/client', 'run', 'build'], {
    cwd: root,
    stdio: 'inherit',
  });
}

if (!existsSync(join(distDir, 'index.html'))) {
  console.error(`[ios:prepare] Missing ${relative(root, join(distDir, 'index.html'))}`);
  process.exit(1);
}
if (!existsSync(bridgeSrc)) {
  console.error(
    `[ios:prepare] Missing ${relative(root, bridgeSrc)} — run 'pnpm install' first.`,
  );
  process.exit(1);
}

rmSync(webBundleDir, { recursive: true, force: true });
mkdirSync(wwwDir, { recursive: true });

let skipped = 0;
let copied = 0;
cpSync(distDir, wwwDir, {
  recursive: true,
  filter: (src) => {
    const rel = relative(distDir, src).split(sep).join('/');
    const name = basename(src);
    if (name === 'native-bridge.js') {
      skipped += 1;
      return false;
    }
    if (/^assets\/index\.esm-.*\.js$/.test(rel)) {
      skipped += 1;
      return false;
    }
    if (statSync(src).isFile()) copied += 1;
    return true;
  },
});

let guarded = 0;
function ensureGuard(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      ensureGuard(p);
    } else if (st.isFile() && /\.(m?js)$/i.test(name)) {
      const content = readFileSync(p, 'utf8');
      if (!content.startsWith('/* clang-format off */')) {
        writeFileSync(p, GUARD + content, 'utf8');
        guarded += 1;
      }
    }
  }
}
ensureGuard(wwwDir);

const bridgeContent = readFileSync(bridgeSrc, 'utf8');
writeFileSync(
  bridgeDst,
  bridgeContent.startsWith('/* clang-format off */') ? bridgeContent : GUARD + bridgeContent,
  'utf8',
);

console.log(
  `[ios:prepare] apps/ios/WebBundle ready (${copied} files copied, ${skipped} stripped, ${guarded} js guarded)`,
);
