import assert from 'node:assert/strict';
import test from 'node:test';
import { StubEvent } from './dom-stub.mjs';
import { gate, sleep, waitFor, World } from './world.mjs';

function scenario(name, setup, body) {
  test(name, async () => {
    const w = await World.open(setup);
    try {
      await body(w);
    } finally {
      w.close();
    }
  });
}

const none = () => {};
const upload = async (w, names) => {
  const input = w.$$('input').find((i) => i.type === 'file');
  input.files = names.map((n) => new File(['x'], n));
  input.dispatchEvent(new StubEvent('change'));
  await sleep(40);
};

for (const [label, space, tabName, route, body, marker] of [
  ['Files', 'Personal Space', 'Files', 'GET /api/v1/drive/list', { path: '/', items: [{ name: 'late.txt', path: '/late.txt' }] }, 'late.txt'],
  ['Goals', 'Tasks & Memory', 'Goals', 'GET /api/v1/pulse', { goals: [{ id: 'g', title: 'Late goal', status: 'active', completedWaves: 0, maxWaves: 1 }] }, 'Late goal'],
  ['Safe', 'Personal Space', 'Safe', 'GET /api/v1/safe/items', { items: [{ id: 's', kind: 'login', title: 'Late login' }] }, 'Late login'],
  ['Code Patches', 'Deep Lab', 'Code Patches', 'GET /api/v1/coding/jobs', { jobs: [{ id: 'j', title: 'Late job', status: 'queued' }] }, 'Late job']
]) {
  const slow = gate();
  scenario(`a slow ${label} mount never paints over the view opened after it`, (w) => {
    w.on(route, async () => { await slow.opened; return body; });
  }, async (w) => {
    await w.go(space, tabName);
    await w.go('Chat');
    slow.open();
    await sleep(30);
    assert.ok(w.$('.grok-textarea'), 'the chat is still on screen');
    assert.ok(!w.screen.includes(marker));
  });
}

scenario('server events and the cadence switch keep a half-filled schedule form', none, async (w) => {
  w.ready();
  await w.go('Tasks & Memory', 'Schedules');
  w.click('+ New schedule');
  w.type(w.field('Title'), 'Morning brief');
  w.type(w.field('Instruction'), 'Read my mail');
  w.click('Every N minutes');
  assert.equal(w.field('Title').value, 'Morning brief');
  assert.equal(w.field('Instruction').value, 'Read my mail');
  w.type(w.field('Every (minutes)'), '15');
  w.stream.emit('pulse-update', {}, 5);
  await sleep(30);
  assert.equal(w.field('Title').value, 'Morning brief');
  assert.equal(w.field('Every (minutes)').value, '15');
  assert.equal(w.document.activeElement, w.field('Every (minutes)'), 'focus stays in the field');
});

scenario('a browser event keeps the address being typed, and shows a new page after Go', none, async (w) => {
  w.ready();
  w.on('POST /api/v1/browser/navigate', () => ({ available: true, running: true, url: 'https://example.com/', elements: [], tabs: [] }));
  const state = (url) => ({ available: true, running: true, url, elements: [], tabs: [] });
  await w.go('Browser & Screen', 'Browser');
  w.stream.emit('browser-state', state('https://old.test/'), 5);
  await sleep(10);
  const box = () => w.$('#view-body form input');
  w.type(box(), 'exam');
  w.stream.emit('browser-state', state('https://old.test/'), 6);
  await sleep(10);
  assert.equal(box().value, 'exam');
  w.type(box(), 'example.com');
  box().closest('form').dispatchEvent(new StubEvent('submit'));
  w.stream.emit('browser-state', state('https://example.com/'), 7);
  await sleep(20);
  assert.equal(box().value, 'https://example.com/');
});

scenario('a language switch keeps what was typed', none, async (w) => {
  await w.go('Tasks & Memory', 'Goals');
  w.click('+ New goal');
  w.type(w.field('Title'), 'Ship it');
  w.click('中文');
  assert.equal(w.$('.modal-card input').value, 'Ship it');
});

scenario('a guidance draft stays with its investigation', (w) => {
  w.on('GET /api/v1/cairn/projects', () => ({ projects: ['a', 'b'].map((id) => ({ id, title: `Case ${id}`, status: 'active', factCount: 0, intentCount: 0 })) }));
  w.on('GET /api/v1/cairn/projects/*', (req) => ({ id: req.path.slice(-1), title: `Board ${req.path.slice(-1)}`, status: 'active', facts: [], intents: [] }));
}, async (w) => {
  await w.go('Deep Lab', 'Investigations');
  await sleep(20);
  w.type(w.$('#view-body form input'), 'look at port 22');
  w.$$('.cairn-item')[1].click();
  await sleep(30);
  assert.match(w.$('.cairn-toolbar').textContent, /Board b/);
  assert.equal(w.$('#view-body form input').value, '');
});

const slowA = gate();
scenario('quick clicks between investigations end on the last one', (w) => {
  w.on('GET /api/v1/cairn/projects', () => ({ projects: ['c', 'a', 'b'].map((id) => ({ id, title: `Case ${id}`, status: 'active', factCount: 0, intentCount: 0 })) }));
  w.on('GET /api/v1/cairn/projects/*', async (req) => {
    const id = req.path.slice(-1);
    if (id === 'a') await slowA.opened;
    return { id, title: `Board ${id}`, status: 'active', facts: [], intents: [] };
  });
}, async (w) => {
  await w.go('Deep Lab', 'Investigations');
  await sleep(20);
  const open = (id) => w.$$('.cairn-item').find((x) => x.textContent.includes(`Case ${id}`)).click();
  open('a');
  open('b');
  await sleep(20);
  slowA.open();
  await sleep(30);
  assert.match(w.$('.cairn-toolbar').textContent, /Board b/);
  assert.match(w.$('.cairn-item.active').textContent, /Case b/);
});

scenario('uploads only claim success when every file arrived', (w) => {
  w.on('POST /api/v1/drive/upload', (req) => (
    req.query.get('path').includes('bad') ? { status: 507, error: 'disk full' } : { ok: true }
  ));
}, async (w) => {
  await w.go('Personal Space', 'Files');
  await upload(w, ['good.txt', 'bad.txt']);
  assert.ok(w.toasts.includes('bad.txt: disk full'));
  assert.ok(w.toasts.includes('Not uploaded: 1/2'));
  assert.ok(!w.toasts.some((x) => x === 'Saved' || x === 'Uploaded'));
});

scenario('folders open even when share links cannot be read, and failed deletes are reported', (w) => {
  w.on('GET /api/v1/drive/shares', () => ({ status: 500, error: 'shares broke' }));
  w.on('GET /api/v1/drive/list', () => ({ path: '/Personal', items: [{ name: 'notes.txt', path: '/Personal/notes.txt' }] }));
  w.on('DELETE /api/v1/drive/item', () => ({ status: 403, error: 'not allowed' }));
}, async (w) => {
  await w.go('Personal Space', 'Files');
  await sleep(20);
  assert.match(w.screen, /notes\.txt/);
  w.click('Delete', w.$('#view-body'));
  await waitFor(() => w.toasts.includes('not allowed'), 'the delete error');
});

scenario('each tab reads only its own data, and history loads page by page', (w) => {
  w.on('GET /api/v1/memory', () => ({ items: [{ id: 'd1', title: 'Coffee', content: 'black' }] }));
  w.on('GET /api/v1/memory/revisions', (req) => {
    const from = Number(req.query.get('offset'));
    const revisions = Array.from({ length: from === 0 ? 20 : 5 }, (_, i) => ({ revId: `r${from + i}`, docId: 'd1', action: 'save', timestamp: 1, snapshot: { title: `Rev ${from + i}` } }));
    return { revisions, total: 25, hasMore: from === 0 };
  });
}, async (w) => {
  w.ready();
  await w.go('Tasks & Memory', 'Goals');
  assert.equal(w.sent('GET', '/api/v1/memory').length, 0);
  assert.equal(w.sent('GET', '/api/v1/memory/revisions').length, 0);
  assert.equal(w.sent('GET', '/api/v1/pulse').pop().query.get('kind'), 'goals');
  await w.go('Tasks & Memory', 'Memory');
  assert.equal(w.sent('GET', '/api/v1/memory/revisions').length, 0);
  w.click('History', w.$('.list-row'));
  await sleep(20);
  assert.equal(w.sent('GET', '/api/v1/memory/revisions')[0].query.get('docId'), 'd1');
  w.click('Load more');
  await sleep(20);
  assert.match(w.screen, /Rev 24/);
  assert.equal(w.button('Load more'), undefined);
});

scenario('goals and schedules say why they stopped, and Resume asks for the right thing', (w) => {
  w.on('GET /api/v1/pulse', () => ({
    goals: [{ id: 'g', title: 'Report', status: 'failed', completedWaves: 1, maxWaves: 3, lastNote: 'model refused',
      checkpoints: [{ title: 'Draft', status: 'failed', summary: 'no sources' }] }],
    schedules: [{ id: 's', title: 'Brief', enabled: true, intervalMinutes: 5, lastStatus: 'paused_owner', lastNote: 'budget reached' }]
  }));
  w.on('POST /api/v1/pulse/schedules/s/toggle', () => ({ ok: true }));
  w.on('POST /api/v1/pulse/goals/g/control', () => ({ status: 500, error: 'cannot resume' }));
}, async (w) => {
  await w.go('Tasks & Memory', 'Goals');
  assert.match(w.screen, /model refused/);
  assert.match(w.screen, /no sources/);
  w.click('Resume');
  await waitFor(() => w.toasts.includes('cannot resume'), 'the error');
  await w.go('Tasks & Memory', 'Schedules');
  assert.match(w.screen, /Waiting for you/);
  assert.match(w.screen, /budget reached/);
  w.click('Resume');
  await sleep(20);
  assert.deepEqual(w.sent('POST', '/api/v1/pulse/schedules/s/toggle')[0].body, { enabled: true });
});

scenario('a draft is sent once however often it is clicked, and an uncertain one can be confirmed', (w) => {
  w.on('GET /api/v1/mail/drafts', () => ({ drafts: [
    { id: 'd1', subject: 'Hi', to: 'bob', status: 'draft' },
    { id: 'd2', subject: 'Lost', to: 'eve', status: 'uncertain_delivery' }
  ] }));
  w.on('POST /api/v1/mail/drafts/d1/send', async () => { await sleep(30); return { ok: true }; });
  w.on('POST /api/v1/mail/drafts/resolve', () => ({ ok: true }));
}, async (w) => {
  await w.go('Personal Space', 'Mail');
  await sleep(20);
  const send = w.button('Send', w.$('#view-body'));
  send.click();
  send.click();
  assert.equal(w.button('Sending...').disabled, true);
  await sleep(70);
  assert.equal(w.sent('POST', '/api/v1/mail/drafts/d1/send').length, 1);
  w.click('Confirm sent');
  await sleep(20);
  assert.equal(w.sent('POST', '/api/v1/mail/drafts/resolve')[0].body.action, 'mark_sent');
});

scenario('an unverified patch needs a second, explicit click', (w) => {
  const job = { id: 'j1', title: 'Fix', status: 'unverified', patch: '+a', receipt: {}, repoPath: '/w' };
  w.on('GET /api/v1/coding/jobs', () => ({ jobs: [job] }));
  w.on('GET /api/v1/coding/jobs/*', () => job);
  w.on('POST /api/v1/coding/jobs/j1/apply', () => ({ ok: true, job: { ...job, appliedAt: 1 } }));
}, async (w) => {
  await w.go('Deep Lab', 'Code Patches');
  await sleep(20);
  w.click('Apply to Workspace');
  await sleep(10);
  assert.equal(w.sent('POST', '/api/v1/coding/jobs/j1/apply').length, 0);
  w.click('Apply unverified patch');
  await sleep(20);
  assert.deepEqual(w.sent('POST', '/api/v1/coding/jobs/j1/apply')[0].body, { acceptUnverified: true });
});

const plan = (extra = {}) => ({ id: 'codex', label: 'Codex', routeProvider: 'codex', defaultRoute: 'codex/default', installed: true, signedIn: true, models: ['default'], ...extra });

scenario('a model sync says whether the list is live, cached or failed', (w) => {
  w.plans = [plan()];
}, async (w) => {
  await w.go('Settings');
  await sleep(20);
  const sync = async (discovery) => {
    w.on('POST /api/v1/plans/codex/discover', () => ({ ok: true, plan: plan({ discovery }) }));
    w.click('Sync', w.$('.plan-row-block'));
    await sleep(40);
    return w.toasts[w.toasts.length - 1];
  };
  assert.match(await sync({ source: 'failed', error: 'not logged in' }), /could not be read.*not logged in/);
  assert.match(await sync({ source: 'cached' }), /last known/);
  assert.match(await sync({ source: 'live' }), /synced/);
});

scenario('a failed CLI update and a failed sign-out are reported as failures', (w) => {
  w.plans = [plan()];
  w.on('POST /api/v1/plans/codex/update', () => ({ status: 502, error: 'npm failed' }));
  w.on('POST /api/v1/plans/codex/signout', () => ({ status: 500, error: 'still signed in' }));
}, async (w) => {
  await w.go('Settings');
  await sleep(20);
  w.click('Update CLI');
  await sleep(40);
  assert.ok(w.toasts.includes('Codex: npm failed'));
  assert.equal(w.toasts.some((x) => /synced|updated/.test(x)), false);
  w.click('Disconnect');
  await waitFor(() => w.toasts.includes('still signed in'), 'the sign-out error');
});

scenario('choosing a default plan keeps custom planner routes and says so', (w) => {
  w.plans = [plan()];
  w.models.config.routes.planner = 'acme/planner-pick';
}, async (w) => {
  await w.go('Settings');
  await sleep(20);
  w.click('Use as default');
  await sleep(30);
  assert.equal(w.models.config.routes.planner, 'acme/planner-pick');
  assert.equal(w.models.config.routes.executor, 'codex/default');
  assert.ok(w.toasts.some((x) => /Planner route/.test(x)));
});

scenario('a failed device revoke is reported', (w) => {
  w.on('GET /api/v1/auth/devices', () => ({ devices: [{ id: 'd1', name: 'Phone' }] }));
  w.on('DELETE /api/v1/auth/devices/d1', () => ({ status: 500, error: 'revoke broke' }));
}, async (w) => {
  await w.go('Settings', 'Security & Apps');
  await sleep(20);
  w.click('Revoke');
  await waitFor(() => w.toasts.includes('revoke broke'), 'the error');
});

scenario('a backup is exported through a one-time link after a fresh code', (w) => {
  w.on('POST /api/v1/backup/export', () => ({ ok: true, downloadUrl: '/api/v1/backup/download/once', sizeBytes: 9 }));
}, async (w) => {
  await w.go('Settings', 'Security & Apps');
  await sleep(20);
  w.type(w.field('Backup passphrase (min 12 chars)'), 'correct horse battery');
  w.click('Export backup');
  const code = await waitFor(() => w.$('#nyx-stepup-totp-modal input'), 'the code prompt');
  w.type(code, '123456');
  w.click('Continue');
  await waitFor(() => w.document.navigations.length > 0, 'the download');
  assert.deepEqual(w.document.navigations, ['/api/v1/backup/download/once']);
  assert.deepEqual(w.sent('POST', '/api/v1/backup/export')[0].body, {
    mode: 'scrypt-pq', passphrase: 'correct horse battery', stepUpCode: '123456', ticket: true
  });
});

scenario('an unreadable proxy policy shows a banner', (w) => {
  w.on('GET /api/v1/egress/outbound-policy', () => ({ policy: { enabled: true }, policyError: 'policy.json: bad seal' }));
}, async (w) => {
  w.ready({ gap: true });
  await waitFor(() => !w.$('.policy-banner').hidden, 'the banner');
  assert.match(w.$('.policy-banner').textContent, /bad seal/);
});
