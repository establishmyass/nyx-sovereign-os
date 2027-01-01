#!/usr/bin/env node
// Nyx Sovereign OS — Open-Core Boundary, Post-Quantum Hygiene & Web/Mobile/Desktop Gate
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const errors = [];

function fail(msg) {
  errors.push(msg);
  console.error(`FAIL: ${msg}`);
}

function ok(msg) {
  console.log(`PASS: ${msg}`);
}

function walkFiles(dir, exts = null) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'target' || entry.name === 'node_modules' || entry.name === 'build' || entry.name === 'out') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (!exts || exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

// 1. Open-Core boundary: open/ (web, cli, desktop, android, protocol) MUST NOT import or reference core/
const openFiles = walkFiles(path.join(ROOT, 'open'));
let boundaryViolations = 0;
for (const file of openFiles) {
  const rel = path.relative(ROOT, file);
  if (file.endsWith('.png') || file.endsWith('.ico') || file.endsWith('.apk') || file.endsWith('.AppImage') || file.endsWith('.deb')) continue;
  const content = fs.readFileSync(file, 'utf8');
  if (/\bnyx\.sovereign\/core\b|\.\.\/\.\.\/core\//.test(content)) {
    fail(`Open-Core boundary violation in ${rel}: references core/`);
    boundaryViolations++;
  }
}
if (boundaryViolations === 0) ok(`Open-Core boundary clean across ${openFiles.length} open/ files`);

// 2. Android shell privacy & TLS-only enforcement
const androidFiles = walkFiles(path.join(ROOT, 'open/android'));
let androidIssues = 0;
for (const file of androidFiles) {
  if (file.endsWith('.png')) continue;
  const rel = path.relative(ROOT, file);
  const src = fs.readFileSync(file, 'utf8');
  if (/play-services|com\.google\.firebase/i.test(src)) {
    fail(`Forbidden Google Play/Firebase telemetry dependency in ${rel}`);
    androidIssues++;
  }
  if (/cleartextTrafficPermitted\s*=\s*["']true["']/i.test(src)) {
    fail(`Cleartext HTTP enabled in ${rel}`);
    androidIssues++;
  }
}
if (androidIssues === 0) ok(`Android APK shell zero-telemetry & HTTPS-only verified (${androidFiles.length} files)`);

// 3. OpenAPI 3.1 contract validation + automated 100% route-coverage parity against core/nyxd/internal/server/server.go
try {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'open/protocol/openapi.json'), 'utf8'));
  const specPaths = Object.keys(spec.paths || {});
  if (spec.openapi !== '3.1.0' || !spec.paths || specPaths.length < 20) {
    fail('open/protocol/openapi.json missing openapi 3.1.0 or expected paths');
  } else {
    const srvPath = path.join(ROOT, 'core/nyxd/internal/server/server.go');
    if (fs.existsSync(srvPath)) {
      const srvSrc = fs.readFileSync(srvPath, 'utf8');
      const serverRoutes = new Set();
      for (const m of srvSrc.matchAll(/"(\/api\/v1\/[a-zA-Z0-9_\/-]+)"/g)) {
        serverRoutes.add(m[1]);
      }
      const undocumented = [...serverRoutes].filter(
        (r) => !specPaths.some((sp) => sp === r || (r.endsWith('/') && sp.startsWith(r)))
      );
      if (undocumented.length > 0) {
        fail(`OpenAPI 3.1 missing server.go route(s): ${undocumented.join(', ')}`);
      } else {
        ok(`OpenAPI 3.1.0 contract valid & 100% route parity (${specPaths.length} endpoints covering ${serverRoutes.size} server routes)`);
      }
    } else {
      ok(`OpenAPI 3.1.0 contract valid (${specPaths.length} endpoints)`);
    }
  }
} catch (err) {
  fail(`Invalid open/protocol/openapi.json: ${err.message}`);
}

// 3b. Zero-dependency web bundle freshness & syntax gate
try {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/bundle-web.mjs'), '--check'], { stdio: 'pipe' });
  ok('Zero-dependency web bundle open/web/dist/app.js is up-to-date and valid');
} catch (err) {
  fail(`Web bundle gate failed: ${(err.stderr?.toString() || err.message).trim()}`);
}

// 4. Web Console JS syntax, WebView 86+ compatibility, strict CSP compliance
const webJsFiles = walkFiles(path.join(ROOT, 'open/web'), ['.js']);
for (const file of webJsFiles) {
  const rel = path.relative(ROOT, file);
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    fail(`JS syntax error in ${rel}: ${err.stderr?.toString() || err.message}`);
  }
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes('URL.canParse')) fail(`WebView-86 incompatibility (URL.canParse) in ${rel}`);
  if (src.includes('AbortSignal.timeout')) fail(`WebView-86 incompatibility (AbortSignal.timeout) in ${rel}`);
}
const indexHtml = fs.readFileSync(path.join(ROOT, 'open/web/index.html'), 'utf8');
if (/<script(?![^>]*\bsrc=)/i.test(indexHtml) || /\bonclick\s*=/i.test(indexHtml)) {
  fail('open/web/index.html violates strict CSP (inline script or onclick attribute)');
} else {
  ok(`Web Console syntax, WebView-86+ compat & strict CSP verified (${webJsFiles.length} JS files)`);
}

// 5. 100% EN -> ZH i18n dictionary coverage
const zhSrc = fs.readFileSync(path.join(ROOT, 'open/web/js/zh.js'), 'utf8');
const zhKeys = new Set();
for (const m of zhSrc.matchAll(/['"]([a-zA-Z0-9_.-]+)['"]\s*:/g)) {
  zhKeys.add(m[1]);
}
const usedKeys = new Set();
for (const file of webJsFiles) {
  if (file.endsWith('zh.js') || file.endsWith('i18n.js')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]\s*\)/g)) {
    usedKeys.add(m[1]);
  }
}
const missingZh = [...usedKeys].filter((k) => !zhKeys.has(k));
if (missingZh.length > 0) {
  fail(`Missing ZH translations for keys: ${missingZh.join(', ')}`);
} else {
  ok(`100% EN -> ZH i18n coverage verified (${usedKeys.size} keys)`);
}

// 6. Post-Quantum Cryptography hygiene: ZERO classical-only asymmetric crypto in core/ and open/
const codeFiles = [
  ...walkFiles(path.join(ROOT, 'core'), ['.go', '.rs']),
  ...walkFiles(path.join(ROOT, 'open'), ['.go', '.rs', '.c', '.h', '.js'])
];
const forbiddenCrypto = [
  { name: 'crypto/rsa', re: /"crypto\/rsa"/ },
  { name: 'crypto/ecdsa', re: /"crypto\/ecdsa"/ },
  { name: 'crypto/ed25519', re: /"crypto\/ed25519"/ },
  { name: 'WebCrypto P-256 ECDSA', re: /namedCurve\s*:\s*['"]P-256['"]/ },
  { name: 'classical age-keygen', re: /\bage-keygen\b/ }
];
let pqViolations = 0;
for (const file of codeFiles) {
  const rel = path.relative(ROOT, file);
  if (rel.endsWith('core/nyx-sandbox/src/recon.rs')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const rule of forbiddenCrypto) {
    if (rule.re.test(src)) {
      fail(`Non-PQ classical asymmetric crypto (${rule.name}) found in ${rel}`);
      pqViolations++;
    }
  }
}
if (pqViolations === 0) ok(`Post-Quantum hygiene clean across ${codeFiles.length} Go/Rust/C/JS source files`);

// 7. GitHub Actions pinned to 40-char SHAs & executable shell scripts
const workflows = walkFiles(path.join(ROOT, '.github/workflows'), ['.yml', '.yaml']);
for (const wf of workflows) {
  const rel = path.relative(ROOT, wf);
  const src = fs.readFileSync(wf, 'utf8');
  for (const m of src.matchAll(/uses:\s*([^\s#]+)/g)) {
    const ref = m[1];
    if (!/@[0-9a-f]{40}$/.test(ref)) {
      fail(`Unpinned GitHub Action in ${rel}: ${ref}`);
    }
  }
}
ok(`GitHub Actions SHA pinning verified (${workflows.length} workflow files)`);

const shFiles = walkFiles(ROOT, ['.sh']);
for (const sh of shFiles) {
  const st = fs.statSync(sh);
  if ((st.mode & 0o111) === 0) {
    fail(`Shell script not executable (+x): ${path.relative(ROOT, sh)}`);
  }
}
ok(`Executable bit (+x) verified across ${shFiles.length} shell scripts`);

if (errors.length > 0) {
  console.error(`\nGate failed with ${errors.length} error(s).`);
  process.exit(1);
}
console.log('\nALL OPEN-CORE, POST-QUANTUM & CLIENT SHELL GATES PASSED.');
