import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerRouter } from '../hooks/register.js';
import { lockRules } from '../src/lock.js';

// A small stand-in for the engine. The store outlives processes like the real
// file does; a process is opened (start, resume, fork) and can change its
// conversation in the order the engine signals it (docs/compatibility.md).
const jevResult = { exitCode: 0, stdout: JSON.stringify({ ok: true, decision: {
  provider: 'jev', providerModel: 'jev-test', choice: 'low', confidence: 0.9, contextScore: 0.95, riskScore: 0.01,
} }), stderr: '' };
const LOCK = { lockServers: 'ops-logs, ops-db', lockFolders: 'ops-notes' };
const never = () => new Promise(() => {});
const refused = async () => { throw new Error('Lock file is already being held'); };
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const sentFirstTurn = 'low'; // What an unlocked turn is rewritten to; a locked one keeps 'high'.

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { wait, open };
}

function machine() {
  const m = { disk: new Map(), sent: [], logs: [], records: [], gate: null, faults: {}, timers: [], now: 0 };
  m.store = {
    get: async key => (m.faults.get ? m.faults.get(key) : m.disk.get(key)),
    set: async (key, value) => { if (m.faults.set) await m.faults.set(key, value); m.disk.set(key, value); },
    delete: async key => { if (m.faults.delete) await m.faults.delete(key); m.disk.delete(key); },
  };
  // Time moves only when a test says so; a sleep ends when its time has come or it is aborted.
  m.sleep = (ms, { signal }) => new Promise((resolve, reject) => {
    const timer = { at: m.now + ms, resolve };
    m.timers.push(timer);
    signal.addEventListener('abort', () => {
      m.timers = m.timers.filter(other => other !== timer);
      reject(new Error('aborted'));
    }, { once: true });
  });
  m.advance = async ms => {
    const end = m.now + ms;
    for (;;) {
      await settle();
      const due = m.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      m.timers = m.timers.filter(timer => timer !== due);
      m.now = Math.max(m.now, due.at);
      due.resolve();
    }
    m.now = end;
    await settle();
  };
  return m;
}

// Runs the work while time passes, so that a wait on an engine call that never answers can end.
const elapsing = async (m, work) => (await Promise.all([work, m.advance(5000)]))[0];

// survive: a start that throws is not an error of the test.
async function launch(m, { id, source = 'startup', cwd = '/home/u/project', options = {}, signal = true, provider = 'jev', mode = 'enforce', host = {}, onHooks, survive = false, order = 'start-first' } = {}) {
  const hooks = [];
  const on = (name, ...args) => { hooks.push({ name, matcher: args.length > 1 ? args[0] : undefined, fn: args.at(-1) }); };
  const conv = { id };
  const jev = provider === 'jev';
  const $ = {
    plugin: { root: '/plugin' },
    command: { register: async () => {} },
    ui: { status() {}, log(text) { m.logs.push(text); } },
    clock: { now: async () => 10, sleep: m.sleep },
    process: { run: async (argv, init) => {
      if (argv[1].endsWith('/scripts/usage.mjs')) {
        m.records.push(JSON.parse(init.stdin));
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (!jev || !argv[1].endsWith('/scripts/jev-request.mjs')) throw new Error('unexpected process');
      m.sent.push(JSON.parse(init.stdin).routingInput);
      if (m.gate) await m.gate.promise;
      return jevResult;
    } },
    session: { id: async () => conv.id },
    store: m.store,
    ...host,
  };
  const opts = jev ? { provider: 'jev', cloudConsent: true, jevApiKey: 'KEY_CANARY', defaultMode: mode, ...options }
    : { defaultMode: mode, ...options };
  registerRouter(on, async () => ({ choice: 'low', contextSufficient: true, risky: false }), opts);
  const find = (name, e) => hooks.find(hook => hook.name === name &&
    (!hook.matcher || (hook.matcher.tool ? hook.matcher.tool.test(e.tool) : e.command === hook.matcher.command)));
  const call = (name, e, next = async value => value) => { const hook = find(name, e); return hook ? hook.fn($, e, next) : next(e); };
  onHooks?.(call);
  let turns = 0;
  // One model request; the effort it leaves with.
  async function request(e) {
    let seen;
    const stream = call('turn.step', { index: 0, effort: 'high', model: 'claude-opus-5-5', messageCount: 1, ...e },
      async function* (value) { seen = value; return 'result'; });
    for (let item = await stream.next(); !item.done; item = await stream.next()) void item;
    return seen.effort;
  }
  const step = turnId => request({ turnId });
  const p = {
    conv, call,
    // Types a prompt and answers it; midTurn runs after the first model request, where tools get called.
    async ask(text, { answer = 'ANSWER_CANARY', midTurn, finish = true } = {}) {
      const turnId = `turn-${++turns}`;
      await call('prompt.submit', { text, origin: { kind: 'composer' }, wait: false },
        async e => { await call('turn.start', { turnId, text: e.text }); return { text: e.text }; });
      const effort = await step(turnId);
      await midTurn?.();
      if (finish) await call('turn.complete', { turnId, reason: 'answer', answer });
      return { effort };
    },
    // Starts a turn whose request to Jev has not been answered yet.
    async begin(text) {
      const turnId = `turn-${++turns}`;
      await call('prompt.submit', { text, origin: { kind: 'composer' }, wait: false },
        async e => { await call('turn.start', { turnId, text: e.text }); return { text: e.text }; });
      return { turnId, finish: async () => { const effort = await step(turnId); await call('turn.complete', { turnId, reason: 'answer', answer: 'A' }); return effort; }, step: () => step(turnId) };
    },
    subagent: (turnId, index = 0) => request({ turnId, index, agentId: 'agent-1' }),
    cmd: args => call('command.run', { command: 'jet-router', args }),
    status: async () => (await p.cmd('status')).text,
    tool: (tool, extra = {}) => call('tool.call', { tool, tool_use_id: 'use-1', ...extra }, async () => ({ result: 'RESULT_CANARY' })),
    // What the engine does: the signal first (the old number still answers), then the new number.
    async switchTo(source, id, nextCwd = cwd) {
      await call('classic.SessionStart', { hook_event_name: 'SessionStart', source, session_id: id, cwd: nextCwd });
      conv.id = id;
    },
    hooks,
  };
  // The engine raises both without waiting for the first (docs/compatibility.md).
  const starts = [() => call('session.start', { cwd }).catch(error => { if (!survive) throw error; })];
  if (signal) starts.push(() => call('classic.SessionStart', { hook_event_name: 'SessionStart', source, session_id: id, cwd }));
  if (order.startsWith('signal-first')) starts.reverse();
  if (order.endsWith('apart')) for (const start of starts) await start();
  else await Promise.all(starts.map(start => start()));
  return p;
}

const asked = m => m.sent.length;
const lockLines = m => m.logs.filter(line => line.includes('운영 데이터를 조회해'));
const query = (p, tool = 'mcp__ops-logs__query_logs', extra) => p.tool(tool, extra);

test('a query to a configured server locks the conversation; nothing more is sent and a second query is not announced again', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
  assert.equal(asked(m), 1);
  m.logs.length = 0;
  await query(p);
  assert.equal(lockLines(m).length, 1);
  assert.deepEqual(await p.ask('AFTER_CANARY'), { effort: 'high' });
  await query(p, 'mcp__ops-db__run');
  assert.deepEqual(await p.ask('AFTER_CANARY_2'), { effort: 'high' });
  assert.equal(asked(m), 1);
  assert.equal(lockLines(m).length, 1);
  assert.match(await p.status(), /자동 잠금: 켜짐 — 운영 데이터 조회 · 풀기: \/jet-router unlock/);
  assert.match(await p.status(), /수동 잠금: 꺼짐/);
  assert.ok(!JSON.stringify(m.sent).includes('AFTER_CANARY'));
});

test('a query by a subagent locks the main conversation', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await query(p, 'mcp__ops-db__run', { agentId: 'agent-1' });
  assert.deepEqual(await p.ask('AFTER_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
  // A server that is not configured locks nothing, and neither does a similar name.
  const other = await launch(machine(), { id: 'conv-2', options: LOCK });
  await query(other, 'mcp__ops-logs-extra__q'); await query(other, 'mcp__ops__q');
  assert.equal((await other.ask('OPEN_CANARY')).effort, sentFirstTurn);
});

test('a session that starts in a configured folder, or below it, starts locked; similar names do not', async () => {
  for (const cwd of ['/home/u/ops-notes', '/home/u/ops-notes/deep/sub', '/home/u/OPS-Notes', 'C:\\work\\Ops-Notes\\x']) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', cwd, options: LOCK });
    assert.deepEqual(await p.ask('FOLDER_CANARY'), { effort: 'high' }, cwd);
    assert.equal(asked(m), 0);
    assert.match(m.logs[0], /잠김\(자동 잠금 폴더에서 시작\) · 풀기: \/jet-router unlock/);
  }
  for (const cwd of ['/home/u/my-ops-notes', '/home/u/ops-notes-old', '/home/u/project']) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', cwd, options: LOCK });
    assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn, cwd);
    assert.doesNotMatch(m.logs[0], /잠김/);
  }
});

test('a conversation locked at its start is stored before anything is typed', async () => {
  for (const first of [{ cwd: '/home/u/ops-notes' }, { source: 'fork' }]) {
    const m = machine();
    await launch(m, { id: 'conv-1', options: LOCK, ...first });
    await settle();
    const resumed = await launch(m, { id: 'conv-1', source: 'resume', cwd: '/home/u/project', options: { lockServers: 'ops-logs' } });
    assert.deepEqual(await resumed.ask('RESUMED_CANARY'), { effort: 'high' }, JSON.stringify(first));
    assert.equal(asked(m), 0);
  }
});

test('resuming a locked conversation in a new process keeps it locked and says why at the start', async () => {
  const m = machine();
  const first = await launch(m, { id: 'conv-1', options: LOCK });
  await query(first);
  await settle();
  const second = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.deepEqual(await second.ask('RESUMED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
  assert.match(m.logs.at(-1), /세션 시작 · 적용\(enforce\) · Jev · 잠김\(운영 데이터 조회\) · 풀기: \/jet-router unlock/);
  // Another conversation of the same store is not affected.
  assert.equal((await (await launch(m, { id: 'conv-2', options: LOCK })).ask('OTHER_CANARY')).effort, sentFirstTurn);
});

test('a reloaded plugin (new module, session.start only) keeps the lock', async () => {
  const m = machine();
  const first = await launch(m, { id: 'conv-1', options: LOCK });
  await query(first);
  await settle();
  const reloaded = await launch(m, { id: 'conv-1', options: LOCK, signal: false });
  assert.deepEqual(await reloaded.ask('RELOADED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
});

test('unlock sends again, a new query locks and announces again, and an unlocked conversation resumes open', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await query(p);
  assert.deepEqual(await p.ask('LOCKED_CANARY'), { effort: 'high' });
  assert.match((await p.cmd('unlock')).text, /수동 잠금: 꺼짐/);
  assert.equal((await p.ask('UNLOCKED_CANARY')).effort, sentFirstTurn);
  assert.equal(asked(m), 1);
  await query(p);
  assert.deepEqual(await p.ask('LOCKED_AGAIN_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 1);
  assert.equal(lockLines(m).length, 2);
  await p.cmd('unlock');
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: { lockServers: 'ops-logs' } });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, sentFirstTurn);
});

test('the previous turn of a locked conversation is never sent as context, also after unlock', async () => {
  const context = { sendTaskContext: true };
  for (const [tool, locks] of [['mcp__ops-logs__query', true], ['mcp__ops-elsewhere__query', false]]) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', options: { ...LOCK, ...context } });
    await p.ask('FIRST_PROMPT', { answer: 'FIRST_ANSWER' });
    await p.ask('LOOKUP_PROMPT', { answer: 'LOOKUP_ANSWER_CANARY', midTurn: () => p.tool(tool) });
    const before = asked(m);
    if (locks) {
      // A turn of the locked conversation must not become the context of the one after unlock.
      await p.ask('LOCKED_PROMPT', { answer: 'LOCKED_ANSWER_CANARY' });
      assert.equal(asked(m), before);
      await p.cmd('unlock');
    }
    await p.ask('NEXT_PROMPT');
    const next = m.sent.at(-1);
    assert.equal(next.prompt, 'NEXT_PROMPT');
    if (locks) {
      assert.equal(next.context.source, 'prompt-only');
      assert.ok(!JSON.stringify(m.sent.slice(2)).includes('LOOKUP'));
      assert.ok(!JSON.stringify(m.sent.slice(2)).includes('LOCKED_'));
    } else assert.match(next.context.text, /LOOKUP_ANSWER_CANARY/);
  }
});

test('a query call passes through on the same tick with the same object, whatever the store does', async () => {
  for (const faults of [{}, { set: refused }, { set: never }, { get: never, set: never }, { get: refused, delete: refused }]) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', options: LOCK });
    Object.assign(m.faults, faults);
    const e = { tool: 'mcp__ops-logs__query', tool_use_id: 'use-1', query: 'LOOKUP_CANARY' };
    const forwarded = [];
    const outcome = { result: 'RESULT_CANARY' };
    const answer = p.call('tool.call', e, async value => { forwarded.push(value); return outcome; });
    assert.equal(forwarded.length, 1, 'next ran on the same tick');
    assert.equal(forwarded[0], e);
    assert.equal(await answer, outcome);
    assert.deepEqual(await p.ask('AFTER_CANARY'), { effort: 'high' });
    assert.equal(asked(m), 0);
  }
});

test('a lock record that cannot be read or understood starts the session locked', async () => {
  for (const [fault, reason] of [[refused, /잠금 기록을 읽지 못함/], [async () => 'UNKNOWN_REASON', /잠금 기록을 읽지 못함/]]) {
    const m = machine();
    m.faults.get = fault;
    const p = await launch(m, { id: 'conv-1', options: LOCK });
    assert.deepEqual(await p.ask('UNREADABLE_CANARY'), { effort: 'high' });
    assert.equal(asked(m), 0);
    assert.match(await p.status(), reason);
    assert.match(m.logs[0], /잠김\(잠금 기록을 읽지 못함\)/);
  }
  const noStore = machine();
  const unreadable = await launch(noStore, { id: 'conv-1', options: LOCK, host: { store: undefined } });
  assert.deepEqual(await unreadable.ask('NO_STORE_CANARY'), { effort: 'high' });
  assert.equal(asked(noStore), 0);
  const noId = await launch(machine(), { id: 'conv-1', options: LOCK, host: { session: { id: refused } } });
  assert.deepEqual(await noId.ask('NO_ID_CANARY'), { effort: 'high' });
});

test('a refused write is retried, and one that keeps failing is repeated on the next turn', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  let refusals = 2;
  m.faults.set = async () => { if (refusals-- > 0) await refused(); };
  await query(p);
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.deepEqual(await resumed.ask('RESUMED_CANARY'), { effort: 'high' });

  const other = machine();
  const q = await launch(other, { id: 'conv-2', options: LOCK });
  other.faults.set = refused;
  await query(q);
  await q.ask('LOCKED_TURN_ONE');
  await settle();
  other.faults.set = undefined; // The store is back: the next turn stores the lock.
  await q.ask('LOCKED_TURN_TWO');
  await settle();
  const again = await launch(other, { id: 'conv-2', source: 'resume', options: LOCK });
  assert.deepEqual(await again.ask('RESUMED_CANARY'), { effort: 'high' });
  assert.equal(asked(other), 0);

  // Either end of a turn is enough to store it: one that never completes, and one whose store came back mid-turn.
  for (const [id, unfinished] of [['conv-3', true], ['conv-4', false]]) {
    const third = machine();
    const r = await launch(third, { id, options: LOCK });
    third.faults.set = refused;
    await query(r);
    await settle();
    const restore = () => { third.faults.set = undefined; };
    // The store comes back only after the start of the turn has given up its own tries.
    const restoreLater = async () => { await settle(); restore(); };
    if (unfinished) { restore(); await r.ask('LOCKED_TURN', { finish: false }); } else await r.ask('LOCKED_TURN', { midTurn: restoreLater });
    await settle();
    const back = await launch(third, { id, source: 'resume', options: LOCK });
    assert.deepEqual(await back.ask('RESUMED_CANARY'), { effort: 'high' }, id);
  }
});

test('a lock set a moment ago is read back by a conversation change while its write is still running', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await p.switchTo('clear', 'conv-2');
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  m.faults.set = () => slow;
  await query(p);
  const hop = (async () => { await p.switchTo('resume', 'conv-1'); await p.switchTo('resume', 'conv-2'); })();
  await settle();
  m.faults.set = undefined;
  release();
  await hop;
  assert.deepEqual(await p.ask('BACK_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
});

test('a conversation locked between turns, as by a background subagent, keeps its last turn from the next conversation', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: { ...LOCK, sendTaskContext: true } });
  await p.ask('FIRST_PROMPT', { answer: 'FIRST_ANSWER_CANARY' });
  await query(p, 'mcp__ops-db__run', { agentId: 'background' });
  await p.switchTo('clear', 'conv-2');
  assert.equal((await p.ask('NEW_CANARY')).effort, sentFirstTurn);
  assert.equal(m.sent.at(-1).context.source, 'prompt-only');
  assert.ok(!JSON.stringify(m.sent.at(-1)).includes('FIRST_'));
});

test('/clear: a query lock ends with the conversation, a manual lock stays, a locked folder locks again', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await query(p);
  assert.deepEqual(await p.ask('LOCKED_CANARY'), { effort: 'high' });
  await p.switchTo('clear', 'conv-2');
  assert.equal((await p.ask('NEW_CONVERSATION_CANARY')).effort, sentFirstTurn);
  assert.equal(asked(m), 1);

  const manual = machine();
  const q = await launch(manual, { id: 'conv-1', options: LOCK });
  await q.cmd('lock');
  await q.switchTo('clear', 'conv-2');
  assert.deepEqual(await q.ask('STILL_LOCKED_CANARY'), { effort: 'high' });
  assert.match(await q.status(), /수동 잠금: 켜짐/);
  await settle();
  const resumed = await launch(manual, { id: 'conv-2', source: 'resume', options: LOCK });
  assert.deepEqual(await resumed.ask('RESUMED_CANARY'), { effort: 'high' });
  assert.equal(asked(manual), 0);

  const folder = machine();
  const r = await launch(folder, { id: 'conv-1', cwd: '/home/u/ops-notes', options: LOCK });
  await r.cmd('unlock');
  assert.equal((await r.ask('UNLOCKED_CANARY')).effort, sentFirstTurn);
  await r.switchTo('clear', 'conv-2', '/home/u/ops-notes');
  assert.deepEqual(await r.ask('FOLDER_AGAIN_CANARY'), { effort: 'high' });
  assert.equal(asked(folder), 1);
  // The folder is judged again for each conversation.
  await r.cmd('unlock');
  await r.switchTo('resume', 'conv-3', '/home/u/project');
  assert.equal((await r.ask('ELSEWHERE_CANARY')).effort, sentFirstTurn);
  await r.switchTo('resume', 'conv-4', '/home/u/ops-notes/sub');
  assert.deepEqual(await r.ask('FOLDER_OTHER_CANARY'), { effort: 'high' });
});

test('/resume of another conversation takes that conversation\'s lock, in both directions', async () => {
  const m = machine();
  const locked = await launch(m, { id: 'conv-locked', options: LOCK });
  await query(locked);
  await settle();
  const p = await launch(m, { id: 'conv-open', options: LOCK });
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
  await p.switchTo('resume', 'conv-locked');
  assert.deepEqual(await p.ask('LOCKED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 1);
  await p.switchTo('resume', 'conv-open');
  assert.equal((await p.ask('OPEN_AGAIN_CANARY')).effort, sentFirstTurn);
  assert.equal(asked(m), 2);
});

test('/branch: a locked conversation hands its lock to the branch, even if nothing is typed there', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await query(p);
  await p.switchTo('fork', 'branch-1');
  assert.deepEqual(await p.ask('BRANCH_CANARY'), { effort: 'high' });
  await settle();

  const quiet = machine();
  const q = await launch(quiet, { id: 'conv-1', options: LOCK });
  await q.cmd('lock');
  await q.switchTo('fork', 'branch-1');
  await settle();
  const resumed = await launch(quiet, { id: 'branch-1', source: 'resume', options: LOCK });
  assert.deepEqual(await resumed.ask('RESUMED_BRANCH_CANARY'), { effort: 'high' });
  assert.equal(asked(quiet), 0);

  const open = machine();
  const r = await launch(open, { id: 'conv-1', options: LOCK });
  await r.switchTo('fork', 'branch-1');
  assert.equal((await r.ask('OPEN_BRANCH_CANARY')).effort, sentFirstTurn);
});

test('--fork-session starts locked when auto-lock is configured, and stays locked when resumed; otherwise it is open', async () => {
  for (const options of [LOCK, { lockServers: 'ops-logs' }, { lockFolders: 'ops-notes' }]) {
    const m = machine();
    const p = await launch(m, { id: 'fork-1', source: 'fork', options });
    assert.deepEqual(await p.ask('FORK_CANARY'), { effort: 'high' });
    await settle();
    const resumed = await launch(m, { id: 'fork-1', source: 'resume', options });
    assert.deepEqual(await resumed.ask('RESUMED_FORK_CANARY'), { effort: 'high' });
    assert.equal(asked(m), 0);
  }
  const m = machine();
  const plain = await launch(m, { id: 'fork-1', source: 'fork' });
  assert.equal((await plain.ask('PLAIN_FORK_CANARY')).effort, sentFirstTurn);
  // Unlocking a forked conversation also ends its fork mark.
  const forked = machine();
  const f = await launch(forked, { id: 'fork-2', source: 'fork', options: LOCK });
  await f.cmd('unlock');
  await settle();
  const again = await launch(forked, { id: 'fork-2', source: 'resume', options: LOCK });
  assert.equal((await again.ask('UNLOCKED_FORK_CANARY')).effort, sentFirstTurn);
  await f.switchTo('resume', 'conv-other');
  await f.switchTo('resume', 'fork-2');
  assert.equal((await f.ask('UNLOCKED_FORK_AGAIN_CANARY')).effort, sentFirstTurn);
});

test('a conversation that changed without any signal is checked before the next send', async () => {
  const m = machine();
  const other = await launch(m, { id: 'conv-locked', options: LOCK });
  await query(other);
  await settle();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
  p.conv.id = 'conv-locked';
  m.logs.length = 0;
  assert.deepEqual(await p.ask('SILENT_SWITCH_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 1);
  assert.equal(m.logs.filter(line => line.includes('이 세션은 잠겨 있어요(운영 데이터 조회)')).length, 1);
  const fresh = await launch(m, { id: 'conv-1', options: LOCK });
  assert.equal((await fresh.ask('OPEN_CANARY')).effort, sentFirstTurn);
  fresh.conv.id = 'conv-unseen';
  assert.equal((await fresh.ask('UNSEEN_CANARY')).effort, sentFirstTurn);
});

test('a query while Jev is still classifying cancels the late recommendation', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  let release;
  m.gate = { promise: new Promise(resolve => { release = resolve; }) };
  const turn = await p.begin('SLOW_CANARY');
  const stepping = turn.step();
  await settle();
  assert.equal(asked(m), 1);
  await query(p);
  release();
  assert.equal(await stepping, 'high');
  m.gate = null;
  // The slow turn is over, so the next input is judged on its own and not skipped as overlapping.
  await p.call('turn.complete', { turnId: turn.turnId, reason: 'answer', answer: 'A' });
  assert.deepEqual(await p.ask('AFTER_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 1);
});

test('while the mode is off a query locks quietly, and turning the mode on afterwards still sends nothing', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK, mode: 'off' });
  m.logs.length = 0;
  await query(p);
  assert.deepEqual(m.logs, []);
  await p.cmd('enforce');
  assert.deepEqual(await p.ask('ENFORCED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
  assert.match(await p.status(), /자동 잠금: 켜짐 — 운영 데이터 조회/);
});

test('fake never asks for the store or the conversation number, and behaves as without the options', async () => {
  const run = async options => {
    const touched = [];
    const spy = name => new Proxy({}, { get: (_, key) => { touched.push(`${name}.${String(key)}`); return async () => undefined; } });
    const m = machine();
    const p = await launch(m, { id: 'conv-1', cwd: '/home/u/ops-notes', provider: 'fake', options, host: { store: spy('store'), session: spy('session') } });
    const result = [await p.ask('FIRST_CANARY')];
    await p.tool('mcp__ops-logs__query');
    result.push(await p.ask('SECOND_CANARY'));
    await p.cmd('lock');
    result.push(await p.ask('LOCKED_CANARY'));
    await p.cmd('unlock');
    await p.switchTo('clear', 'conv-2');
    result.push(await p.ask('CLEARED_CANARY'), await p.status());
    await settle();
    assert.deepEqual(touched, []);
    return [result, m.logs];
  };
  const [withOptions, plain] = [await run(LOCK), await run({})];
  assert.deepEqual(withOptions, plain);
  assert.deepEqual(plain[0].slice(0, 2), [{ effort: 'low' }, { effort: 'low' }]);
  assert.deepEqual(plain[0][2], { effort: 'high' });
  assert.doesNotMatch(plain[0][4], /자동 잠금/);
});

test('options are read as names: separators, tool names, patterns, the names the engine produces and values that are not text', () => {
  const rule = value => lockRules({ lockServers: value });
  const matches = (value, tool) => rule(value).tools?.test(tool) ?? false;
  assert.deepEqual(rule(' ops-logs , ,ops-db ').servers, ['ops-logs', 'ops-db']);
  for (const name of ['ops-logs', 'mcp__ops-logs', 'mcp__ops-logs__', 'mcp__ops-logs__*', 'mcp__ops-logs__query', 'OPS-LOGS']) {
    assert.ok(matches(name, 'mcp__ops-logs__query'), name);
  }
  for (const value of ['ops-db;ops-logs', 'ops-db\nops-logs', 'ops-db，ops-logs', 'ops-db、ops-logs', 'ops-db;, \n ops-logs']) {
    assert.ok(matches(value, 'mcp__ops-logs__query'), value);
    assert.ok(matches(value, 'mcp__ops-db__query'), value);
  }
  assert.ok(matches('claude.ai Ops Data', 'mcp__claude_ai_Ops_Data__query'));
  assert.ok(matches('a.b+c(d)[e]', 'mcp__a_b_c_d__e___query'));
  // The engine may keep or shorten the run of _ that a connector name with several special characters becomes.
  for (const tool of ['mcp__claude_ai_Ops_Prod_Data__query', 'mcp__claude_ai_Ops__Prod__Data__query', 'mcp__claude_ai_Ops_Prod__Data__query']) {
    assert.ok(matches('claude.ai Ops (Prod) Data', tool), tool);
  }
  for (const tool of ['mcp__claude_ai_Ops__Prod___query', 'mcp__claude_ai_Ops__Prod__query']) assert.ok(matches('claude.ai Ops (Prod)', tool), tool);
  // A server of a plugin is named after the plugin too; its own name is enough, and so is the whole name.
  assert.ok(matches('logs', 'mcp__plugin_acme_logs__query'));
  assert.ok(matches('plugin:acme:logs', 'mcp__plugin_acme_logs__query'));
  assert.ok(!matches('logs', 'mcp__plugin_acme_logs_extra__query'));
  // A name without any letter the engine keeps matches the servers that have none, and nothing else.
  assert.ok(matches('운영로그', 'mcp______query'));
  assert.ok(!matches('운영로그', 'mcp__ops-logs__query'));
  assert.ok(!matches('운영로그', 'mcp__plugin_acme_logs__query'));
  assert.ok(!matches('ops.logs', 'mcp__opsXlogs__query'));
  assert.ok(!matches('ops', 'mcp__ops-logs__query'));
  assert.ok(!matches('ops-logs', 'mcp__ops-logs-extra__query'));
  assert.ok(!matches('ops-logs', 'mcp__my-ops-logs__query'));
  assert.ok(!matches('ops-logs', 'Bash'));
  assert.ok(!matches('ops-logs', 'mcp__ops-db__query'));
  for (const value of [undefined, null, 42, true, ['ops-logs'], {}, '', ' , ', 'mcp__']) {
    const rules = rule(value);
    assert.deepEqual([rules.active, rules.tools], [false, null], String(value));
  }
  const folders = value => lockRules({ lockFolders: value });
  assert.ok(folders(' Ops-Notes/ ').covers('/home/u/ops-notes/sub'));
  assert.ok(folders('ops-notes, other').covers('C:\\Other'));
  assert.ok(folders('parent/ops-notes').covers('/x/ops-notes'));
  for (const value of ['ops-notes/*', 'ops-notes/**', 'ops-notes/.', '/home/u/ops-notes/', './ops-notes/*']) {
    assert.deepEqual(folders(value).folders, ['ops-notes'], value);
  }
  assert.ok(folders('\u00e9').covers('/x/e\u0301/y'));
  assert.ok(!folders('ops-notes').covers('/x/my-ops-notes'));
  assert.ok(!folders('ops-notes').covers('/x/ops-notes-old'));
  assert.ok(!folders('ops-notes').covers(undefined));
  assert.ok(!folders('ops-notes').covers(42));
  for (const value of [undefined, null, 42, ['ops-notes'], '', ' / ', '*', ' ./* ']) assert.equal(folders(value).active, false, String(value));
});

test('a conversation that is not locked sends exactly the same with and without the options, and a change of conversation is silent', async () => {
  const run = async options => {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', cwd: '/home/u/project', options: { sendTaskContext: true, ...options } });
    const efforts = [(await p.ask('FIRST_CANARY', { answer: 'FIRST_ANSWER_CANARY' })).effort];
    await p.tool('mcp__other-server__query');
    efforts.push((await p.ask('SECOND_CANARY', { answer: 'SECOND_ANSWER_CANARY' })).effort);
    m.logs.length = 0;
    await p.switchTo('clear', 'conv-2');
    assert.deepEqual(m.logs, []);
    efforts.push((await p.ask('THIRD_CANARY')).effort);
    return { sent: m.sent, logs: m.logs, efforts, status: (await p.status()).replace(/\n자동 잠금: .*/, '') };
  };
  const [withOptions, plain] = [await run(LOCK), await run({})];
  assert.deepEqual(withOptions, plain);
  assert.deepEqual(plain.efforts, ['low', 'low', 'low']);
  assert.equal(plain.sent.length, 3);
  // The answer before the change belongs to the other conversation.
  assert.match(plain.sent[1].context.text, /FIRST_ANSWER_CANARY/);
  assert.equal(plain.sent[2].context.source, 'prompt-only');
});

// Conversations that were locked, by the store: the next process finds them.
async function lockedConversation(m, id, how = 'query') {
  const p = await launch(m, { id, options: LOCK });
  if (how === 'manual') await p.cmd('lock');
  else await query(p);
  await settle();
  return p;
}

const changeLines = m => m.logs.filter(line => line.includes('이 세션은 잠겨 있어요'));
const unsavedLines = m => m.logs.filter(line => line.includes('잠금을 저장하지 못했어요'));

test('a lock is set before the result of the query arrives, not after', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  const result = gate();
  const call = p.call('tool.call', { tool: 'mcp__ops-logs__query' }, async () => { await result.wait; return { result: 'RESULT_CANARY' }; });
  assert.equal(lockLines(m).length, 1);
  assert.match(await p.status(), /자동 잠금: 켜짐/);
  assert.equal((await p.ask('DURING_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
  result.open();
  await call;
});

test('a query that arrives while the record of the start is still being read stays locked', async () => {
  const m = machine();
  const slow = gate();
  m.faults.get = async () => { await slow.wait; };
  let early;
  const opening = launch(m, { id: 'conv-1', options: LOCK, onHooks: call => { early = call; } });
  await settle();
  await early('tool.call', { tool: 'mcp__ops-logs__query' }, async () => 'RESULT_CANARY');
  slow.open();
  const p = await opening;
  assert.equal((await p.ask('AFTER_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
});

test('a query that arrives while /clear reads the record of the new conversation stays locked', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  const slow = gate();
  m.faults.get = async () => { await slow.wait; };
  const change = p.switchTo('clear', 'conv-2');
  await settle();
  await query(p);
  slow.open();
  await change;
  m.faults.get = undefined;
  assert.equal((await p.ask('AFTER_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
});

test('a manual lock and a query lock do not replace each other: the manual lock stays through /clear', async () => {
  for (const order of ['lock then query', 'query then lock']) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', options: LOCK });
    if (order === 'lock then query') {
      await p.cmd('lock');
      await query(p);
    } else {
      await query(p);
      await p.cmd('lock');
    }
    await p.switchTo('clear', 'conv-2');
    assert.equal((await p.ask('STILL_CANARY')).effort, 'high', order);
    assert.equal(asked(m), 0);
  }
});

test('a manual lock is kept when the same conversation is resumed, says why, and survives /clear', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: {} });
  await p.cmd('lock');
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: {} });
  assert.match(m.logs.at(-1), /잠김\(직접 잠금\)/);
  assert.match(await resumed.status(), /수동 잠금: 켜짐/);
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
  await resumed.switchTo('clear', 'conv-2');
  assert.equal((await resumed.ask('CLEARED_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
});

test('classic.SessionStart hands on the event and returns what the rest of the chain answered', async () => {
  for (const provider of ['jev', 'fake']) {
    for (const id of ['conv-1', 'conv-2']) {
      const p = await launch(machine(), { id: 'conv-1', provider, options: LOCK });
      const e = { hook_event_name: 'SessionStart', source: 'clear', session_id: id, cwd: '/home/u/project' };
      const answer = { additionalContext: 'OTHER_HOOK_CANARY' };
      let received;
      assert.equal(await p.call('classic.SessionStart', e, async value => { received = value; return answer; }), answer);
      assert.equal(received, e);
    }
  }
});

test('a change to a locked conversation says so in one line, with the reason', async () => {
  const m = machine();
  await lockedConversation(m, 'conv-locked');
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.logs.length = 0;
  await p.switchTo('resume', 'conv-locked');
  assert.deepEqual(m.logs, ['이 세션은 잠겨 있어요(운영 데이터 조회) · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock']);
  m.logs.length = 0;
  await p.switchTo('fork', 'branch-1');
  assert.equal(changeLines(m).length, 1);
  await p.cmd('lock');
  m.logs.length = 0;
  await p.switchTo('clear', 'conv-3');
  assert.deepEqual(m.logs, ['이 세션은 잠겨 있어요(직접 잠금) · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock']);
});

test('the status names what auto-lock is waiting for', async () => {
  const p = await launch(machine(), { id: 'conv-1', options: LOCK });
  assert.match(await p.status(), /자동 잠금: 대기 — 서버 ops-logs, ops-db · 폴더 ops-notes/);
});

test('/compact keeps the lock state and says nothing', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await query(p);
  m.logs.length = 0;
  await p.switchTo('compact', 'conv-1');
  assert.deepEqual(m.logs, []);
  assert.equal((await p.ask('COMPACT_CANARY')).effort, 'high');
  const folder = await launch(machine(), { id: 'conv-1', cwd: '/home/u/ops-notes', options: LOCK });
  await folder.cmd('unlock');
  await folder.switchTo('compact', 'conv-1');
  assert.equal((await folder.ask('COMPACT_OPEN_CANARY')).effort, sentFirstTurn);
});

test('a slow unlock cannot undo the lock of a later query', async () => {
  const m = machine();
  const p = await lockedConversation(m, 'conv-1');
  const slow = gate();
  m.faults.delete = () => slow.wait;
  await p.cmd('unlock');
  await settle();
  await query(p);
  await settle();
  slow.open();
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
});

test('a lock is stored for the conversation that queried, even if the conversation changed before the write ran', async () => {
  const m = machine();
  const p = await lockedConversation(m, 'conv-1');
  const slow = gate();
  m.faults.delete = () => slow.wait;
  await p.cmd('unlock');
  await settle();
  await query(p);
  const change = p.switchTo('clear', 'conv-2');
  p.conv.id = 'conv-2';
  slow.open();
  await change;
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
});

test('two quick changes of conversation: the later one decides, whichever read finishes first', async () => {
  for (const order of ['later read first', 'earlier read first']) {
    const m = machine();
    m.disk.set('lock:conv-locked', 'query');
    const p = await launch(m, { id: 'conv-1', options: LOCK });
    const reads = { 'lock:conv-open': gate(), 'lock:conv-locked': gate() };
    m.faults.get = async key => { await reads[key].wait; return m.disk.get(key); };
    const first = p.call('classic.SessionStart', { source: 'resume', session_id: 'conv-open', cwd: '/home/u/project' });
    await settle();
    const second = p.call('classic.SessionStart', { source: 'resume', session_id: 'conv-locked', cwd: '/home/u/project' });
    await settle();
    const [early, late] = order === 'later read first' ? ['lock:conv-locked', 'lock:conv-open'] : ['lock:conv-open', 'lock:conv-locked'];
    reads[early].open();
    await settle();
    reads[late].open();
    await first;
    await second;
    p.conv.id = 'conv-locked';
    m.faults.get = undefined;
    // The later conversation is locked and announced as soon as the changes are done; the one passed through is neither.
    assert.equal(changeLines(m).length, 1, order);
    assert.equal((await p.ask('LATER_CANARY')).effort, 'high', order);
    assert.equal(asked(m), 0);
    assert.equal(changeLines(m).length, 1, order);
    await settle();
    const passed = await launch(m, { id: 'conv-open', source: 'resume', options: LOCK });
    assert.equal((await passed.ask('PASSED_CANARY')).effort, sentFirstTurn, order);
  }
});

test('a conversation number that cannot be read right before a send stops the send', async () => {
  let broken = false;
  const m = machine();
  const id = async () => {
    if (broken) throw new Error('no answer');
    return 'conv-1';
  };
  const p = await launch(m, { id: 'conv-1', options: LOCK, host: { session: { id } } });
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
  broken = true;
  assert.equal((await p.ask('BLIND_CANARY')).effort, 'high');
  assert.equal(asked(m), 1);
});

test('a resumed conversation still says why it was locked', async () => {
  for (const [first, reason] of [[{ cwd: '/home/u/ops-notes' }, /자동 잠금 폴더에서 시작/], [{ source: 'fork' }, /갈라져 나옴/]]) {
    const m = machine();
    await launch(m, { id: 'conv-1', options: LOCK, ...first });
    await settle();
    await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
    assert.match(m.logs.at(-1), reason);
  }
});

test('unlock holds at once after a lock was inherited in a locked folder', async () => {
  const m = machine();
  const cwd = '/home/u/ops-notes';
  const p = await launch(m, { id: 'conv-1', cwd, options: LOCK });
  await p.switchTo('fork', 'branch-1', cwd);
  await p.cmd('unlock');
  await settle();
  assert.equal((await p.ask('UNLOCKED_CANARY')).effort, sentFirstTurn);
});

test('passing through a locked conversation drops the turn of the one before', async () => {
  const m = machine();
  m.disk.set('lock:conv-locked', 'query');
  const p = await launch(m, { id: 'conv-1', options: { ...LOCK, sendTaskContext: true } });
  await p.ask('ONE_CANARY', { answer: 'ANSWER_ONE_CANARY' });
  await p.switchTo('resume', 'conv-locked');
  await p.switchTo('resume', 'conv-3');
  await p.ask('THREE_CANARY');
  assert.equal(m.sent.at(-1).context.source, 'prompt-only');
});

test('the notice of a query names the way out', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.logs.length = 0;
  await query(p);
  assert.deepEqual(m.logs, ['운영 데이터를 조회해 이 세션을 잠갔어요 · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock']);
});

test('a conversation number that cannot be read never writes a record that belongs to nobody', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK, host: { session: { id: refused } } });
  await query(p);
  await p.ask('NO_ID_CANARY');
  await settle();
  assert.deepEqual([...m.disk.keys()].filter(key => /null|undefined/.test(key)), []);
});

test('a locked conversation writes its record once, and an open one never touches the disk', async () => {
  const m = machine();
  let writes = 0;
  const counted = name => async (...args) => { writes++; return m.store[name](...args); };
  const store = { get: m.store.get, set: counted('set'), delete: counted('delete') };
  const p = await launch(m, { id: 'conv-1', options: LOCK, host: { store } });
  await p.ask('OPEN_CANARY');
  await settle();
  assert.equal(writes, 0);
  await query(p);
  await p.ask('FIRST_CANARY');
  await query(p);
  await p.ask('SECOND_CANARY');
  await settle();
  assert.equal(writes, 1);
});

test('a query is stored although the read at the start had failed, and so are a branch and a locked folder', async () => {
  for (const [first, queried] of [[{}, true], [{ source: 'fork' }, false], [{ cwd: '/home/u/ops-notes' }, false]]) {
    const m = machine();
    m.faults.get = refused;
    const p = await launch(m, { id: 'conv-1', options: LOCK, ...first });
    m.faults.get = undefined;
    if (queried) {
      await query(p);
      // The reason is the query now, and it is not announced a second time.
      assert.match(await p.status(), /자동 잠금: 켜짐 — 운영 데이터 조회/);
      assert.deepEqual(lockLines(m), []);
    }
    await p.ask('LOCKED_CANARY');
    await settle();
    const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
    assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high', JSON.stringify(first));
    assert.equal(asked(m), 0);
  }
  // A read that failed on its own says nothing about the conversation.
  const m = machine();
  m.faults.get = refused;
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.faults.get = undefined;
  assert.equal((await p.ask('UNREADABLE_CANARY')).effort, 'high');
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, sentFirstTurn);
});

test('a lock the store keeps refusing is announced once and shown in the status; it holds in this process and is stored when the store is back', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.faults.set = refused;
  await query(p);
  for (const text of ['ONE_CANARY', 'TWO_CANARY', 'THREE_CANARY']) await p.ask(text);
  await settle();
  assert.deepEqual(unsavedLines(m), ['잠금을 저장하지 못했어요 · 지금은 잠겨 있지만, 이 대화를 다시 열면 풀릴 수 있어요']);
  assert.match(await p.status(), /자동 잠금: 켜짐 — 운영 데이터 조회 · 저장하지 못함\(다시 열면 풀릴 수 있음\) · 풀기/);
  await p.switchTo('clear', 'conv-2');
  await p.switchTo('resume', 'conv-1');
  assert.equal((await p.ask('BACK_CANARY')).effort, 'high');
  assert.equal(asked(m), 0);
  m.faults.set = undefined;
  await p.ask('STORED_CANARY');
  await settle();
  assert.doesNotMatch(await p.status(), /저장하지 못함/);
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');
  assert.equal(unsavedLines(m).length, 1);
});

test('a manual lock that cannot be stored says so in the manual line of the status', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.faults.set = refused;
  await p.cmd('lock');
  await settle();
  assert.equal(unsavedLines(m).length, 1);
  assert.match(await p.status(), /수동 잠금: 켜짐 — 분류 일시 정지 · 저장하지 못함\(다시 열면 풀릴 수 있음\)/);
});

test('/resume of a conversation without a record keeps a manual lock, announces it and stores it', async () => {
  const m = machine();
  await lockedConversation(m, 'conv-queried');
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await p.cmd('lock');
  m.logs.length = 0;
  await p.switchTo('resume', 'conv-new');
  assert.deepEqual(changeLines(m), ['이 세션은 잠겨 있어요(직접 잠금) · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock']);
  assert.deepEqual(await p.ask('NEW_CANARY'), { effort: 'high' });
  await settle();
  const reopened = await launch(m, { id: 'conv-new', source: 'resume', options: LOCK });
  assert.deepEqual(await reopened.ask('REOPENED_CANARY'), { effort: 'high' });
  // The conversation that has a lock of its own shows it, and the manual lock still follows the person.
  m.logs.length = 0;
  await p.switchTo('resume', 'conv-queried');
  assert.match(changeLines(m)[0], /운영 데이터 조회/);
  await p.switchTo('clear', 'conv-3');
  assert.deepEqual(await p.ask('CLEARED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
  // Unlock ends it for good.
  await p.cmd('unlock');
  await p.switchTo('clear', 'conv-4');
  assert.equal((await p.ask('UNLOCKED_CANARY')).effort, sentFirstTurn);
  await p.switchTo('resume', 'conv-5');
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
});

test('a conversation with a manual lock that is opened while a query arrives stays manual through /clear', async () => {
  const m = machine();
  await lockedConversation(m, 'conv-manual', 'manual');
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  const slow = gate();
  m.faults.get = async key => { await slow.wait; return m.disk.get(key); };
  const change = p.switchTo('resume', 'conv-manual');
  await settle();
  await query(p, 'mcp__ops-db__run', { agentId: 'background' });
  slow.open();
  await change;
  m.faults.get = undefined;
  await p.switchTo('clear', 'conv-2');
  assert.deepEqual(await p.ask('CLEARED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
});

test('a query between the signal of a change and the new number does not lower the manual lock of the conversation that was left', async () => {
  const m = machine();
  const p = await lockedConversation(m, 'conv-1', 'manual');
  const slow = gate();
  m.faults.get = async key => { await slow.wait; return m.disk.get(key); };
  const change = p.call('classic.SessionStart', { source: 'resume', session_id: 'conv-2', cwd: '/home/u/project' });
  await settle();
  await query(p);
  slow.open();
  await change;
  p.conv.id = 'conv-2';
  m.faults.get = undefined;
  await settle();
  const reopened = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.match(await reopened.status(), /수동 잠금: 켜짐/);
  await p.switchTo('clear', 'conv-3');
  assert.deepEqual(await p.ask('CLEARED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
});

test('unlock right after the signal of /resume frees the new conversation and leaves the one that was left locked', async () => {
  const m = machine();
  m.disk.set('lock:conv-resumed', 'query');
  const p = await lockedConversation(m, 'conv-1');
  await p.call('classic.SessionStart', { source: 'resume', session_id: 'conv-resumed', cwd: '/home/u/project' });
  await p.cmd('unlock');
  p.conv.id = 'conv-resumed';
  await settle();
  assert.equal((await p.ask('FREED_CANARY')).effort, sentFirstTurn);
  const left = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await left.ask('LEFT_CANARY')).effort, 'high');
});

test('a turn that starts or a subagent that finishes right after the signal of /resume does not lock the conversation that was left', async () => {
  const m = machine();
  m.disk.set('lock:conv-resumed', 'query');
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  await p.call('classic.SessionStart', { source: 'resume', session_id: 'conv-resumed', cwd: '/home/u/project' });
  await p.call('turn.start', { turnId: 'turn-x', text: 'NOTIFICATION_CANARY' });
  await p.call('turn.complete', { turnId: 'sub-1', agentId: 'agent-1', reason: 'answer' });
  p.conv.id = 'conv-resumed';
  await settle();
  const left = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await left.ask('LEFT_CANARY')).effort, sentFirstTurn);
});

test('a branch made while the record is still being read, and one made from a conversation that could not be read, are locked', async () => {
  const m = machine();
  const slow = gate();
  m.faults.get = async () => { await slow.wait; };
  let early;
  const opening = launch(m, { id: 'conv-1', options: LOCK, onHooks: call => { early = call; } });
  await settle();
  await early('classic.SessionStart', { source: 'fork', session_id: 'branch-1', cwd: '/home/u/project' });
  slow.open();
  const p = await opening;
  p.conv.id = 'branch-1';
  m.faults.get = undefined;
  assert.deepEqual(await p.ask('BRANCH_CANARY'), { effort: 'high' });
  await settle();
  const reopened = await launch(m, { id: 'branch-1', source: 'resume', options: LOCK });
  assert.deepEqual(await reopened.ask('REOPENED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);

  const broken = machine();
  broken.faults.get = refused;
  const q = await launch(broken, { id: 'conv-1', options: LOCK });
  broken.faults.get = undefined;
  await q.switchTo('clear', 'conv-2');
  assert.deepEqual(await q.ask('CLEARED_CANARY'), { effort: 'high' });
  assert.equal(asked(broken), 0);
  // What could not be read is no reason to keep the new conversation locked for good.
  await settle();
  const fresh = await launch(broken, { id: 'conv-2', source: 'resume', options: LOCK });
  assert.equal((await fresh.ask('FRESH_CANARY')).effort, sentFirstTurn);
});

test('a conversation opened in two processes: a query in one stops the other at its next input', async () => {
  const m = machine();
  const one = await launch(m, { id: 'conv-1', options: LOCK });
  const other = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await other.ask('OPEN_CANARY')).effort, sentFirstTurn);
  await query(one);
  await settle();
  m.logs.length = 0;
  assert.deepEqual(await other.ask('OTHER_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 1);
  assert.equal(changeLines(m).length, 1);
});

test('a lock stored late, after the plugin was reloaded, is seen at the next input', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  const slow = gate();
  m.faults.set = () => slow.wait;
  await p.cmd('lock');
  const reloaded = await launch(m, { id: 'conv-1', options: LOCK, signal: false });
  m.faults.set = undefined;
  slow.open();
  await settle();
  assert.deepEqual(await reloaded.ask('RELOADED_CANARY'), { effort: 'high' });
  assert.equal(asked(m), 0);
});

test('a record that cannot be read at the next input leaves an open conversation open, and unlock holds while the store is broken', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.faults.get = refused;
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
  const broken = machine();
  broken.faults.get = refused;
  const q = await launch(broken, { id: 'conv-1', options: LOCK });
  assert.equal((await q.ask('LOCKED_CANARY')).effort, 'high');
  await q.cmd('unlock');
  assert.equal((await q.ask('UNLOCKED_CANARY')).effort, sentFirstTurn);
  assert.equal(asked(broken), 1);
});

test('a store or a conversation number that never answers locks without holding up the start, /clear or the first request', async () => {
  const cases = [
    ['the store', m => { m.faults.get = never; }, {}],
    ['the conversation number', () => {}, { session: { id: never } }],
  ];
  for (const [name, fault, host] of cases) {
    const m = machine();
    fault(m);
    const p = await elapsing(m, launch(m, { id: 'conv-1', options: LOCK, host }));
    assert.match(m.logs[0], /잠김\(잠금 기록을 읽지 못함\)/, name);
    await elapsing(m, p.switchTo('clear', 'conv-2'));
    assert.deepEqual(await elapsing(m, p.ask('NO_ANSWER_CANARY')), { effort: 'high' }, name);
    assert.equal(asked(m), 0);
  }
  // A write that never ends holds back the read behind it, which then counts as unreadable.
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  m.faults.set = never;
  await query(p);
  await elapsing(m, p.switchTo('clear', 'conv-2'));
  assert.deepEqual(await elapsing(m, p.ask('BLOCKED_CANARY')), { effort: 'high' });
  assert.equal(asked(m), 0);
  // An answer that is late but within the wait does not lock.
  const late = machine();
  const slow = gate();
  late.faults.get = async () => { await slow.wait; };
  const opening = launch(late, { id: 'conv-1', options: LOCK });
  await late.advance(500);
  slow.open();
  const open = await opening;
  assert.equal((await open.ask('LATE_CANARY')).effort, sentFirstTurn);
});

test('what an open conversation had decided still holds while the record of a new conversation is read', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: { ...LOCK, usageLog: true } });
  const main = await p.begin('MAIN_CANARY');
  assert.equal(await main.step(), 'low');
  assert.equal(await p.subagent('sub-1', 0), 'low');
  const slow = gate();
  m.faults.get = async key => { await slow.wait; return m.disk.get(key); };
  const change = p.switchTo('clear', 'conv-2');
  await settle();
  assert.equal(await p.subagent('sub-1', 1), 'low');
  await p.call('turn.complete', { turnId: 'sub-1', agentId: 'agent-1', reason: 'answer', durationMs: 5 });
  m.logs.length = 0;
  await p.call('turn.complete', { turnId: main.turnId, reason: 'answer', answer: 'ANSWER_CANARY', durationMs: 5 });
  slow.open();
  await change;
  assert.deepEqual(m.records.map(record => record.kind), ['subagent', 'main']);
  assert.equal(m.logs.filter(line => line.includes('Jev.enforce()')).length, 1);
});

test('the next input is classified although the registration of the command was refused', async () => {
  const m = machine();
  const register = async () => { throw new Error('policy'); };
  const p = await launch(m, { id: 'conv-1', options: LOCK, host: { command: { register } }, survive: true });
  await settle();
  assert.equal((await p.ask('REFUSED_CANARY')).effort, sentFirstTurn);
});

test('a turn that starts and ends while the record of the start is still being read does not lock the conversation for good', async () => {
  const m = machine();
  const slow = gate();
  m.faults.get = async () => { await slow.wait; };
  let early;
  const opening = launch(m, { id: 'conv-1', options: LOCK, onHooks: call => { early = call; } });
  await settle();
  await early('turn.start', { turnId: 'turn-early', text: 'EARLY_CANARY' });
  await early('turn.complete', { turnId: 'turn-early', reason: 'answer', answer: 'A' });
  slow.open();
  await opening;
  await settle();
  m.faults.get = undefined;
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, sentFirstTurn);
});

test('a query is stored for the conversation known so far when its number cannot be read any more', async () => {
  const m = machine();
  let broken = false;
  const id = async () => {
    if (broken) throw new Error('no answer');
    return 'conv-1';
  };
  const p = await launch(m, { id: 'conv-1', options: LOCK, host: { session: { id } } });
  broken = true;
  await query(p);
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');
});

test('a lock whose record was deleted is stored again by the next query', async () => {
  const m = machine();
  const p = await lockedConversation(m, 'conv-1');
  m.disk.clear();
  await query(p);
  await settle();
  const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');
});

test('a conversation that changed without any signal is judged as a new conversation: its folder, its record, and the turn before it', async () => {
  const cwd = '/home/u/ops-notes';
  const folder = machine();
  const p = await launch(folder, { id: 'conv-1', cwd, options: LOCK });
  await p.cmd('unlock');
  assert.equal((await p.ask('OPEN_CANARY')).effort, sentFirstTurn);
  p.conv.id = 'conv-2';
  // Stored by the check itself, also when the turn never gets to its end.
  const silent = await p.begin('SILENT_CANARY');
  assert.equal(await silent.step(), 'high');
  assert.equal(asked(folder), 1);
  await settle();
  // It was stored: the same conversation opened elsewhere is locked as well.
  const resumed = await launch(folder, { id: 'conv-2', source: 'resume', options: LOCK });
  assert.equal((await resumed.ask('RESUMED_CANARY')).effort, 'high');

  const m = machine();
  m.disk.set('lock:conv-locked', 'query');
  const q = await launch(m, { id: 'conv-1', options: { ...LOCK, sendTaskContext: true } });
  await q.ask('ONE_CANARY', { answer: 'ANSWER_ONE_CANARY' });
  q.conv.id = 'conv-locked';
  const locked = await q.begin('LOCKED_CANARY');
  assert.equal(await locked.step(), 'high');
  await q.switchTo('clear', 'conv-3');
  assert.equal((await q.ask('THREE_CANARY')).effort, sentFirstTurn);
  assert.equal(m.sent.at(-1).context.source, 'prompt-only');
});

test('a change of conversation that comes while the start still asks for the number decides the conversation', async () => {
  const m = machine();
  m.disk.set('lock:conv-2', 'query');
  const number = gate();
  const slow = gate();
  const host = { session: { id: async () => { await number.wait; return 'conv-1'; } } };
  let early;
  const opening = launch(m, { id: 'conv-1', options: LOCK, host, onHooks: call => { early = call; } });
  await settle();
  m.faults.get = async key => { await slow.wait; return m.disk.get(key); };
  const change = early('classic.SessionStart', { source: 'resume', session_id: 'conv-2', cwd: '/home/u/project' });
  await settle();
  number.open();
  await settle();
  slow.open();
  const p = await opening;
  await change;
  assert.match(await p.status(), /자동 잠금: 켜짐 — 운영 데이터 조회/);
  assert.equal(changeLines(m).length, 1);
});

test('a manual lock set while the first request of a turn waits for the record is not replaced by what the record says', async () => {
  const m = machine();
  const p = await launch(m, { id: 'conv-1', options: LOCK });
  const slow = gate();
  m.faults.get = async key => { await slow.wait; return m.disk.get(key); };
  m.disk.set('lock:conv-1', 'query'); // Stored by another process after this one had started.
  const turn = await p.begin('WAITING_CANARY');
  const stepping = turn.step();
  await settle();
  await p.cmd('lock');
  slow.open();
  assert.equal(await stepping, 'high');
  assert.match(await p.status(), /수동 잠금: 켜짐/);
});

test('reading the resources of a configured server locks the conversation, and the call passes through unchanged', async () => {
  for (const tool of ['ReadMcpResourceTool', 'ReadMcpResourceDirTool']) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', options: LOCK });
    const e = { tool, tool_use_id: 'use-1', server: 'ops-logs', uri: 'file:///LOOKUP_CANARY' };
    const forwarded = [];
    const outcome = { result: 'RESULT_CANARY' };
    const answer = p.call('tool.call', e, async value => { forwarded.push(value); return outcome; });
    assert.equal(forwarded.length, 1, 'next ran on the same tick');
    assert.equal(forwarded[0], e);
    assert.equal(await answer, outcome);
    assert.equal(lockLines(m).length, 1);
    assert.deepEqual(await p.ask('AFTER_CANARY'), { effort: 'high' }, tool);
    assert.equal(asked(m), 0);

    const other = machine();
    const q = await launch(other, { id: 'conv-1', options: LOCK });
    await q.call('tool.call', { tool, tool_use_id: 'use-1', server: 'ops-elsewhere', uri: 'x' }, async value => value);
    await q.call('tool.call', { tool, tool_use_id: 'use-2', uri: 'x' }, async value => value);
    assert.equal((await q.ask('OPEN_CANARY')).effort, sentFirstTurn, tool);
    assert.deepEqual(lockLines(other), []);
  }
  // Only the two tools that read are held; listing resources reads nothing.
  assert.equal(lockRules({ lockServers: 'ops-logs' }).tools.test('ListMcpResourcesTool'), false);
});

test('a process start is no change of conversation, in whichever order its two signals come', async () => {
  for (const order of ['start-first', 'signal-first', 'start-first apart', 'signal-first apart']) {
    const m = machine();
    const fresh = await launch(m, { id: 'conv-1', options: LOCK, order });
    assert.equal((await fresh.ask('NEW_CANARY')).effort, sentFirstTurn, order);
    const resumed = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK, order });
    assert.equal((await resumed.ask('RESUMED_CANARY')).effort, sentFirstTurn, order);
    await resumed.tool('mcp__ops-logs__query');
    await settle();
    m.logs.length = 0;
    const locked = await launch(m, { id: 'conv-1', source: 'resume', options: LOCK, order });
    assert.equal((await locked.ask('LOCKED_CANARY')).effort, 'high', order);
    assert.equal(m.logs.filter(line => line.includes('잠')).length, 1, `${order}: said once`);
    const forked = await launch(m, { id: 'fork-1', source: 'fork', options: LOCK, order });
    assert.equal((await forked.ask('FORKED_CANARY')).effort, 'high', order);
    assert.match(await forked.status(), /다른 대화에서 갈라져 나옴/, order);
    await settle();
    assert.equal(m.disk.get('lock:fork-1'), 'fork', order);
    const plain = await launch(m, { id: 'fork-2', source: 'fork', order });
    assert.equal((await plain.ask('PLAIN_CANARY')).effort, sentFirstTurn, order);
    assert.deepEqual([...m.disk.keys()].sort(), ['lock:conv-1', 'lock:fork-1'], order);
  }
});

test('a fork whose record could not be read at the start stays locked when it is reopened', async () => {
  for (const order of ['start-first', 'signal-first', 'start-first apart', 'signal-first apart']) {
    const m = machine();
    m.faults.get = refused;
    const forked = await launch(m, { id: 'fork-1', source: 'fork', options: LOCK, order });
    m.faults.get = undefined;
    assert.equal((await forked.ask('FORKED_CANARY')).effort, 'high', order);
    await settle();
    const reopened = await launch(m, { id: 'fork-1', source: 'resume', options: LOCK, order });
    assert.equal((await reopened.ask('REOPENED_CANARY')).effort, 'high', order);
    assert.equal(asked(m), 0, order);
  }
});

test('the previous turn is sent only within its own conversation: not after /clear or /resume, still after /branch', async () => {
  for (const [source, carried, signal] of [['clear', false, true], ['resume', false, true], ['fork', true, true], ['clear', false, false]]) {
    const m = machine();
    const p = await launch(m, { id: 'conv-1', options: { sendTaskContext: true } });
    await p.ask('ONE_CANARY', { answer: 'ANSWER_ONE_CANARY' });
    await p.ask('TWO_CANARY', { answer: 'ANSWER_TWO_CANARY' });
    assert.match(m.sent.at(-1).context.text, /ANSWER_ONE_CANARY/); // Within the conversation it is.
    if (signal) await p.switchTo(source, 'conv-2');
    else p.conv.id = 'conv-2';
    await p.ask('THREE_CANARY', { answer: 'ANSWER_THREE_CANARY' });
    assert.equal(m.sent.length, 3);
    assert.equal(JSON.stringify(m.sent.at(-1)).includes('ANSWER_TWO_CANARY'), carried, `${source} ${signal}`);
    await p.ask('FOUR_CANARY');
    assert.match(m.sent.at(-1).context.text, /ANSWER_THREE_CANARY/); // The new conversation has its own.
  }
});
