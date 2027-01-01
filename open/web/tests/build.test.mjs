import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLER = path.resolve(WEB, '../../scripts/bundle-web.mjs');

function checkout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-build-'));
  fs.cpSync(WEB, path.join(root, 'open/web'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(BUNDLER, path.join(root, 'scripts/bundle-web.mjs'));
  const file = (rel) => path.join(root, 'open/web', rel);
  return {
    read: (rel) => fs.readFileSync(file(rel), 'utf8'),
    append: (rel, text) => fs.appendFileSync(file(rel), text),
    bundle: (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/bundle-web.mjs'), ...args], { encoding: 'utf8' }),
    close: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

const version = (text, asset) => text.match(new RegExp(`${asset.replace('.', '\\.')}\\?v=([0-9a-f]{12})`))[1];
const cacheName = (text) => text.match(/CACHE_NAME = '(nyx-shell-[0-9a-f]{12})'/)[1];

test('every asset URL and the cache name follow the file contents', () => {
  const c = checkout();
  try {
    assert.equal(c.bundle().status, 0);
    const before = { index: c.read('index.html'), sw: c.read('sw.js') };
    assert.equal(c.bundle().status, 0);
    assert.equal(c.read('index.html'), before.index, 'same contents, same stamps');
    assert.equal(c.read('sw.js'), before.sw);
    assert.equal(c.bundle('--check').status, 0);

    c.append('css/app.css', '\n.new-rule { color: red; }\n');
    const stale = c.bundle('--check');
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /index\.html is stale/);

    assert.equal(c.bundle().status, 0);
    const index = c.read('index.html');
    const sw = c.read('sw.js');
    assert.notEqual(version(index, '/css/app.css'), version(before.index, '/css/app.css'));
    assert.equal(version(index, '/dist/app.js'), version(before.index, '/dist/app.js'));
    assert.equal(version(sw, '/css/app.css'), version(index, '/css/app.css'));
    assert.notEqual(cacheName(sw), cacheName(before.sw));
  } finally {
    c.close();
  }
});

test('a worker that cannot fetch every file does not take over', async () => {
  for (const broken of [false, true]) {
    const handlers = {};
    let skipped = false;
    const self = {
      addEventListener: (type, fn) => { handlers[type] = fn; },
      skipWaiting: () => { skipped = true; }
    };
    vm.runInNewContext(fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8'), {
      self,
      URL,
      Request: class { constructor(url) { this.url = url; } },
      caches: { open: async () => ({ put: async () => {} }) },
      fetch: async (req) => ({ ok: !(broken && req.url.startsWith('/dist/')), status: broken ? 404 : 200 })
    });
    let install;
    handlers.install({ waitUntil: (p) => { install = p; } });
    const ok = await install.then(() => true, () => false);
    assert.equal(ok, !broken);
    assert.equal(skipped, !broken);
  }
});

test('modern CSS has a fallback for WebView 86', () => {
  const css = fs.readFileSync(path.join(WEB, 'css/app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, body] of css.matchAll(/\{([^{}]*)\}/g)) {
    const decls = body.split(';').map((d) => d.trim()).filter(Boolean);
    decls.forEach((decl, i) => {
      const before = decls.slice(0, i);
      if (decl.startsWith('inset:')) {
        for (const side of ['top', 'right', 'bottom', 'left']) {
          assert.ok(before.some((d) => d.startsWith(`${side}:`)), `inset without ${side}: ${body}`);
        }
      }
      if (decl.includes('color-mix(')) {
        const prop = `${decl.split(':')[0]}:`;
        assert.ok(before.some((d) => d.startsWith(prop) && !d.includes('color-mix(')), `no fallback: ${decl}`);
      }
    });
  }
  assert.match(css, /@supports not \(aspect-ratio/);
  assert.doesNotMatch(css, /:is\(|:where\(|:has\(/);
});
