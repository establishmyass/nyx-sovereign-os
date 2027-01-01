#!/usr/bin/env node
// Proves that the regression tests work. For every audit finding the original defect is put back into a copy of
// the current code, and the named test has to fail. A test that still passes proves nothing about its finding.
//
//   node scripts/prove-regressions.mjs            all findings
//   node scripts/prove-regressions.mjs P0-05 ...  only these
//
// Web findings are proven differently: their tests run against the web files of the audited commit itself.
// The Android tests run only if NYX_JUNIT_CP names the JUnit and Hamcrest jars; CI runs them through Gradle.
//
// Needs Go, Rust, Node and git; some browser tests need Chromium and Xvfb. Your checkout is not changed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MUTATIONS, WEB_BASE, WEB_TESTS } from './regression-mutations.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const only = process.argv.slice(2);
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-prove-'));
const files = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'core', 'open', 'scripts', 'deploy'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
for (const rel of files.stdout.split('\0').filter(Boolean)) {
  if (!fs.existsSync(path.join(ROOT, rel))) continue;
  fs.mkdirSync(path.dirname(path.join(copy, rel)), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), path.join(copy, rel));
}
const env = { ...process.env, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || path.join(copy, 'target') };

function run(test) {
  const [kind, where, name] = test;
  const sh = (cmd, args, cwd) => spawnSync(cmd, args, { cwd: path.join(copy, cwd), env, encoding: 'utf8', timeout: 180_000, maxBuffer: 1 << 26 });
  let r;
  if (kind === 'go') r = sh('go', ['test', '-count=1', '-timeout=90s', '-run', `^(${name})$`, where], 'core/nyxd');
  else if (kind === 'cli') r = sh('go', ['test', '-count=1', '-timeout=90s', '-run', `^(${name})$`, '.'], 'open/cli');
  else if (kind === 'rust') r = sh('cargo', ['test', '-q', '--manifest-path', `${where}/Cargo.toml`, name], '.');
  else if (kind === 'js') r = sh('node', ['--test', '--test-name-pattern', name, where], '.');
  else if (kind === 'sh') r = sh('bash', [where], '.');
  else if (kind === 'java') {
    const list = (dir, names) => names.map((n) => `${dir}/java/os/nyx/android/${n}.java`);
    fs.rmSync(path.join(copy, 'classes'), { recursive: true, force: true });
    const src = [...list('src/main', ['Address', 'Bridge', 'EventReader', 'StreamPosition']), ...list('src/test', [name])];
    r = sh('javac', ['-d', path.join(copy, 'classes'), '-cp', process.env.NYX_JUNIT_CP, ...src], 'open/android');
    if (r.status !== 0) return { passed: false, broken: true, out: r.stderr };
    r = sh('java', ['-cp', `${path.join(copy, 'classes')}:${process.env.NYX_JUNIT_CP}`, 'org.junit.runner.JUnitCore', `os.nyx.android.${name}`], 'open/android');
  } else throw new Error(`unknown test kind ${kind}`);
  const out = `${r.stdout}\n${r.stderr}`;
  const broken = /\[build failed\]|\[setup failed\]|error(\[E\d+\])?: could not compile|SyntaxError|no tests to run|running 0 tests\n\ntest result: ok[^\n]*\n*$/.test(out);
  const ranNothing = kind === 'js' && /ℹ tests 0|# tests 0/.test(out);
  return { passed: r.status === 0, broken: broken || ranNothing, out };
}

let bad = 0;
const proven = new Set();
const baseline = new Map();
try {
  for (const m of MUTATIONS) {
    if (only.length && !only.includes(m.id)) continue;
    const label = `${m.id.padEnd(6)} ${m.what}`;
    if (m.test[0] === 'java' && !process.env.NYX_JUNIT_CP) {
      console.log(`skipped         ${label} (set NYX_JUNIT_CP)`);
      continue;
    }
    const key = JSON.stringify(m.test);
    if (!baseline.has(key)) baseline.set(key, run(m.test));
    const clean = baseline.get(key);
    if (!clean.passed || clean.broken) {
      console.log(`BASELINE FAILS  ${label}\n${clean.out.slice(-1500)}`);
      bad++;
      continue;
    }
    const originals = new Map();
    let problem = '';
    for (const [file, find, replace] of m.edits) {
      const p = path.join(copy, file);
      const src = fs.readFileSync(p, 'utf8');
      if (!originals.has(p)) originals.set(p, src);
      if (src.split(find).length !== 2) problem = `text not found exactly once in ${file}: ${find.slice(0, 70)}`;
      else fs.writeFileSync(p, src.replace(find, () => replace));
    }
    const res = problem ? null : run(m.test);
    for (const [p, src] of originals) fs.writeFileSync(p, src);
    if (problem) console.log(`CANNOT INJECT   ${label}: ${problem}`);
    else if (res.broken) console.log(`DOES NOT BUILD  ${label}\n${res.out.slice(0, 900)}`);
    else if (res.passed) console.log(`NOT CAUGHT      ${label} (${m.test[2] || m.test[1]})`);
    else {
      console.log(`caught          ${label} (${m.test[2] || m.test[1]})`);
      proven.add(m.id);
      continue;
    }
    bad++;
  }
  const web = WEB_TESTS.filter((w) => !only.length || only.includes(w.id));
  if (web.length) {
    const base = path.join(copy, 'audited');
    fs.mkdirSync(base);
    const tar = spawnSync('git', ['archive', WEB_BASE, 'open/web/js'], { cwd: ROOT, maxBuffer: 1 << 28 });
    if (tar.status !== 0) throw new Error(`commit ${WEB_BASE} is not available: ${tar.stderr}`);
    spawnSync('tar', ['-x', '-C', base], { input: tar.stdout });
    for (const w of web) {
      const label = `${w.id.padEnd(6)} ${w.name}`;
      const js = (dir) => spawnSync('node', ['--test', '--test-name-pattern', `^${w.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'open/web/tests/chat.test.mjs', 'open/web/tests/views.test.mjs'],
        { cwd: copy, env: { ...env, NYX_WEB_JS: path.join(dir, 'open/web/js') }, encoding: 'utf8', timeout: 120_000 });
      const now = js(copy);
      const then = js(base);
      if (now.status === 0 && /ℹ pass [1-9]/.test(now.stdout) && then.status !== 0) {
        console.log(`caught          ${label} (fails on ${WEB_BASE})`);
        proven.add(w.id);
      } else {
        console.log(`${now.status === 0 ? 'NOT CAUGHT     ' : 'BASELINE FAILS '} ${label}`);
        bad++;
      }
    }
  }
} finally {
  fs.rmSync(copy, { recursive: true, force: true });
}
console.log(`\n${proven.size} findings proven, ${bad} problem(s)`);
process.exit(bad ? 1 : 0);
