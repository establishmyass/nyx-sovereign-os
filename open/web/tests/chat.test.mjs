import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryStorage, StubEvent } from './dom-stub.mjs';
import { gate, sleep, waitFor, World } from './world.mjs';

const user = (content) => ({ role: 'user', content });
const nyx = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
const png = () => new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' });
const isLocked = (w) => Boolean(w.$('.send-circle.stop')) || w.$('.send-circle').disabled;

function scenario(name, setup, body, domOptions) {
  test(name, async () => {
    const w = await World.open(setup, domOptions);
    try {
      await body(w);
    } finally {
      w.close();
    }
  });
}

const acceptsChat = (w) => w.on('POST /api/v1/chat', () => ({ runId: 'r1' }));

scenario('a finished reply stays on screen while and after the saved session loads', acceptsChat, async (w) => {
  w.ready();
  await w.send('hello');
  w.run('text-delta', { delta: 'The answer is 42' });
  await sleep(10);
  assert.match(w.screen, /The answer is 42/);

  const slow = gate();
  w.sessions.main = { ...w.sessions.main, messages: [user('hello'), nyx('The answer is 42')] };
  w.on('GET /api/v1/sessions', async (req) => {
    if (req.query.get('list')) return { sessions: [] };
    await slow.opened;
    return w.sessions.main;
  });
  w.run('done');
  await sleep(20);
  assert.match(w.screen, /The answer is 42/, 'the draft must stay until the saved reply is there');
  assert.equal(isLocked(w), false);
  slow.open();
  await sleep(30);
  assert.equal(w.screen.split('The answer is 42').length - 1, 1, 'shown exactly once');
});

scenario('a reply that was never streamed appears from the saved session', acceptsChat, async (w) => {
  w.ready();
  await w.send('hello');
  w.sessions.main = { ...w.sessions.main, messages: [user('hello'), nyx('Saved reply')] };
  w.run('done');
  await waitFor(() => w.screen.includes('Saved reply'), 'the saved reply');
});

scenario('an approval card appears on the approval event, and goes away once decided', () => {}, async (w) => {
  w.ready();
  w.approvals = [{ code: 'A1', toolName: 'mail_send', detail: 'to bob' }];
  w.on('POST /api/v1/sentinel/approvals/decide', () => { w.approvals = []; return { ok: true }; });
  w.stream.emit('approval', { toolName: 'mail_send' }, 3);
  await waitFor(() => w.$('.inline-approval'), 'the approval card');
  w.click('Allow');
  await waitFor(() => !w.$('.inline-approval'), 'the card to go');
  assert.equal(w.sent('POST', '/api/v1/sentinel/approvals/decide')[0].body.decision, 'approved');
});

const answer = gate();
scenario('a run that ends before its POST is answered does not lock the chat', (w) => {
  w.on('POST /api/v1/chat', async () => { await answer.opened; return { runId: 'r1' }; });
}, async (w) => {
  w.ready();
  await w.send('quick');
  w.sessions.main = { ...w.sessions.main, messages: [user('quick'), nyx('Done already')] };
  w.run('text-delta', { delta: 'Done already' });
  w.run('done');
  await sleep(20);
  answer.open();
  await sleep(30);
  assert.equal(isLocked(w), false);
  assert.match(w.screen, /Done already/);
});

scenario('reconnecting after a gap reads the chat again and clears a run the server lost', acceptsChat, async (w) => {
  w.ready({ seq: 7 });
  await w.send('hello');
  w.run('text-delta', { delta: 'partial' });
  await sleep(10);
  assert.equal(isLocked(w), true);

  const first = w.stream;
  first.onerror();
  await waitFor(() => w.stream !== first, 'the reconnect', 3000);
  assert.match(w.stream.url, /since=2/);
  assert.match(w.stream.url, /boot=b1/);
  w.sessions.main = { ...w.sessions.main, messages: [user('hello'), nyx('The full reply')] };
  w.approvals = [{ code: 'A2', toolName: 'missed_tool' }];
  w.ready({ bootId: 'b2', seq: 3, gap: true });
  await waitFor(() => w.screen.includes('The full reply'), 'the reply that was missed');
  await waitFor(() => w.screen.includes('missed_tool'), 'the approval that was missed');
  assert.equal(isLocked(w), false);
});

scenario('a run started just after the ready snapshot survives it', acceptsChat, async (w) => {
  await w.send('hello');
  w.sessions.main = { ...w.sessions.main, messages: [user('hello')], activeRunIds: ['r1'] };
  w.ready({ activeRuns: [] });
  await sleep(30);
  assert.equal(isLocked(w), true);
  w.run('text-delta', { delta: 'still here' });
  await waitFor(() => w.screen.includes('still here'), 'the live text');
});

scenario('a reload in the middle of a run shows Stop again', (w) => {
  w.sessions.main = { id: 'main', messages: [user('long job')], activePlan: null, activeRunIds: ['r9'] };
}, async (w) => {
  assert.ok(w.$('.send-circle.stop'));
});

scenario('Stop unlocks the composer when the server no longer has the run, and reports failures', acceptsChat, async (w) => {
  w.ready();
  await w.send('hello');
  w.on('POST /api/v1/runs/r1/stop', () => ({ status: 500, error: 'stop broke' }));
  w.click('Stop');
  await waitFor(() => w.toasts.includes('stop broke'), 'the error');
  w.on('POST /api/v1/runs/r1/stop', () => ({ stopped: false }));
  w.click('Stop');
  await waitFor(() => !isLocked(w), 'the composer to unlock');
});

scenario('a busy chat gives the message back and follows the running turn', (w) => {
  w.on('POST /api/v1/chat', () => ({ status: 409, error: 'busy', activeRunId: 'r8' }));
}, async (w) => {
  w.ready();
  w.sessions.main = { ...w.sessions.main, activeRunIds: ['r8'] };
  await w.send('second thought');
  await sleep(20);
  assert.equal(w.$('.grok-textarea').value, 'second thought');
  assert.ok(w.$('.send-circle.stop'));
});

scenario('thinking effort and model route are saved independently', () => {}, async (w) => {
  w.ready();
  w.$('.effort-pill').click();
  w.click('High');
  await sleep(25);
  assert.deepEqual(w.sent('POST', '/api/v1/models/config')[0].body, { reasoningEffort: 'high' });
  assert.match(w.$('.effort-pill').textContent, /High/);

  w.$('.model-pill').click();
  w.click('acme / large');
  await sleep(25);
  assert.equal(w.sent('POST', '/api/v1/models/config')[1].body.reasoningEffort, undefined);
  assert.match(w.$('.model-pill').textContent, /large/, 'the pill shows the new route');
  assert.match(w.$('.effort-pill').textContent, /High/, 'the effort survives the route change');
  assert.equal(w.models.config.reasoningEffort, 'high');
  assert.equal(w.models.config.dailyLimitUsd, 5);
});

scenario('switching the chat model keeps a custom planner route', (w) => {
  w.models.config.routes.planner = 'acme/planner-pick';
}, async (w) => {
  w.$('.model-pill').click();
  w.click('acme / large');
  await sleep(25);
  assert.equal(w.models.config.routes.executor, 'acme/large');
  assert.equal(w.models.config.routes.planner, 'acme/planner-pick');
});

scenario('each chat keeps its own draft text and images', acceptsChat, async (w) => {
  w.ready();
  await w.dropFiles(w.$('.grok-composer'), [png()]);
  w.type(w.$('.grok-textarea'), 'for main only');
  assert.equal(w.$$('.staged-img-card').length, 1);

  await w.openChat('Other');
  assert.equal(w.$('.grok-textarea').value, '');
  assert.equal(w.$$('.staged-img-card').length, 0);
  w.type(w.$('.grok-textarea'), 'for other');

  await w.openChat('Main');
  assert.equal(w.$('.grok-textarea').value, 'for main only');
  assert.equal(w.$$('.staged-img-card').length, 1);
});

scenario('images are sent as mimeType and dataB64, and Retry sends them again', (w) => {
  w.on('POST /api/v1/chat', () => ({ status: 502, error: 'model down' }));
}, async (w) => {
  w.ready();
  await w.dropFiles(w.$('.grok-composer'), [png()]);
  await w.send('what is this?');
  await waitFor(() => w.button('Retry'), 'Retry');
  acceptsChat(w);
  w.click('Retry');
  await sleep(20);
  const [a, b] = w.sent('POST', '/api/v1/chat').map((c) => c.body);
  assert.deepEqual(a.images, [{ mimeType: 'image/png', dataB64: 'QUJD', name: 'cat.png' }]);
  assert.deepEqual(b.images, a.images);
  assert.equal(b.message, 'what is this?');

  // A run that fails later keeps the turn too.
  w.run('error', { error: 'provider overloaded' });
  await waitFor(() => w.button('Retry'), 'Retry after the run error');
  w.on('POST /api/v1/chat', () => ({ runId: 'r2' }));
  w.click('Retry');
  await sleep(20);
  assert.deepEqual(w.sent('POST', '/api/v1/chat')[2].body.images, a.images);
});

scenario('saved images without data load by blob id or show a placeholder', (w) => {
  w.sessions.main = {
    id: 'main',
    messages: [{ ...user('look'), images: [{ mimeType: 'image/png', blobId: 'b7' }, { name: 'old.png' }] }],
    activePlan: null
  };
}, async (w) => {
  assert.match(w.$('.turn-img-thumb').src, /^\/api\/v1\/sessions\/image\?sessionId=main&blobId=b7$/);
  assert.match(w.$('.turn-images').textContent, /old\.png/);
});

scenario('deleting the main chat clears it at once', (w) => {
  w.sessions.main = { id: 'main', messages: [user('secret'), nyx('old reply')], activePlan: null, activeRunIds: [] };
  w.on('DELETE /api/v1/sessions', () => { delete w.sessions.main; return { ok: true }; });
}, async (w) => {
  w.ready();
  assert.match(w.screen, /old reply/);
  const row = w.$$('.thread-row').find((r) => r.textContent.includes('Main'));
  w.click('Delete', row);
  w.click('Delete?');
  await sleep(40);
  assert.doesNotMatch(w.screen, /old reply/);
});

scenario('plan progress, verification and an interrupted reply are shown', acceptsChat, async (w) => {
  w.ready();
  await w.send('build it');
  const plan = {
    goal: 'Ship', verificationCmd: 'make test', replanIf: ['tests fail'], revision: 2,
    steps: [{ title: 'Write code', status: 'done' }, { title: 'Run tests', status: 'in_progress', note: 'slow' }],
    verification: { status: 'running', output: '' }
  };
  w.run('plan-updated', { plan });
  await waitFor(() => w.$('.plan-strip'), 'the plan');
  assert.match(w.$('.plan-strip').textContent, /Plan 1\/2.*Checking result/);
  w.run('plan-updated', { plan: { ...plan, revision: 1, steps: [{ title: 'Stale', status: 'pending' }] } });
  await sleep(10);
  assert.doesNotMatch(w.$('.plan-strip').textContent, /Stale/);
  w.sessions.main = { ...w.sessions.main, messages: [user('build it'), nyx('half', { interrupted: true })] };
  w.run('error', { error: 'stopped' });
  await waitFor(() => w.screen.includes('Interrupted'), 'the interrupted label');
});

const tab = memoryStorage();
scenario('an unsent draft survives a page reload', () => {}, async (w) => {
  w.type(w.$('.grok-textarea'), 'half a thought');
  w.window.dispatchEvent(new StubEvent('pagehide'));
}, { sessionStorage: tab });
scenario('...and is back in the next page', () => {}, async (w) => {
  assert.equal(w.$('.grok-textarea').value, 'half a thought');
}, { sessionStorage: tab });

scenario('two renders in one frame still end at the newest message', acceptsChat, async (w) => {
  const { CommanderView } = await w.module('commander.js');
  const original = CommanderView.prototype.render;
  let view = null;
  CommanderView.prototype.render = function render(...args) { view = this; return original.apply(this, args); };
  try {
    w.ready();
    await w.send('hello');
    await sleep(20);
    globalThis.__stubScrollHeight = 3000;
    view.render();
    await sleep(20);
    view.render(); // its scroll position is applied in the next frame
    view.render(); // must not read "top" from the render before it
    await sleep(20);
    assert.equal(w.$('.chat-scroll').scrollTop, 3000);
  } finally {
    CommanderView.prototype.render = original;
    delete globalThis.__stubScrollHeight;
  }
});

scenario('notifications follow the language of the console', acceptsChat, async (w) => {
  const bodies = [];
  globalThis.window.nyxDesktop = { notify: (n) => bodies.push(n.body) };
  try {
    w.ready();
    await w.send('hello');
    await w.click('中文');
    w.stream.emit('approval', { toolName: 'mail_send' }, 3);
    w.run('done');
    await sleep(20);
    assert.equal(bodies.length, 2, JSON.stringify(bodies));
    for (const body of bodies) assert.match(body, /[\u4e00-\u9fff]/, `not Chinese: ${body}`);
  } finally {
    delete globalThis.window.nyxDesktop;
    await w.click('EN');
  }
});
