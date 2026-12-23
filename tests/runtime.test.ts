import { describe, expect, mock, test, tier } from 'claude-code/testing';

tier('user');

describe('installed Claude function-hook contract (no model or network)', () => {
  test('loads the plugin, defaults off, and forwards shadow requests unchanged', async ($, on) => {
    mock.clock(on);
    mock.store(on);
    on('session.id', () => ({ value: 'RUNTIME_CONVERSATION' }));
    const requests: unknown[] = [];
    const logs: string[] = [];
    const engine = $;
    let processes = 0;
    const usageLines: Record<string, unknown>[] = [];
    on('process.run', ($, e) => {
      if (e.argv[1].endsWith('/scripts/usage.mjs') && e.argv[2] === 'report') {
        return { value: { exitCode: 0, stdout: 'REPORT_TABLE\n', stderr: '' } };
      }
      if (e.argv[1].endsWith('/scripts/usage.mjs')) {
        expect(e.argv[2]).toBe('record');
        expect(e.init?.stdin ?? '').not.toContain('CANARY');
        usageLines.push(JSON.parse(e.init?.stdin ?? '{}'));
        return { value: { exitCode: 0, stdout: '', stderr: '' } };
      }
      processes++;
      expect(e.argv[0]).toBe('node');
      expect(e.argv[1].endsWith('/scripts/jev-request.mjs')).toBe(true);
      expect(JSON.stringify(e.argv)).not.toContain('CANARY');
      expect(e.init?.timeoutMs).toBe(4000);
      expect(JSON.parse(e.init?.stdin ?? '{}').routingInput.prompt).toBe('RUNTIME_CANARY');
      return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, decision: {
        provider: 'jev', choice: 'low', confidence: 0.8, contextScore: 0.9, riskScore: 0.1,
      } }), stderr: '' } };
    });
    on('session.start', ($, e) => ({ cwd: e.cwd }));
    on('command.register', ($, e) => ({ value: { command: e.name } }));
    on('ui.status', () => ({ value: undefined }));
    on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined }; });
    on('turn.start', ($, e) => ({ turnId: e.turnId }));
    on('turn.complete', ($, e) => {
      expect(logs).toHaveLength(0);
      return { text: e.answer };
    });
    on('prompt.submit', async ($, e) => {
      await engine.turn.start({ turnId: 'runtime-turn', text: e.text });
      return { text: e.text, origin: e.origin };
    });
    on('turn.step', async function* ($, e) {
      requests.push(e);
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null };
    });
    await $.session.start({ cwd: '/offline-no-sdd', surface: 'terminal', isInteractive: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('세션 시작 · 꺼짐(off)');
    logs.length = 0;
    const command = (args: string) => $.command.run({ command: 'jet-router', args, origin: { kind: 'composer' } });
    const initialStatus = (await command('status')).text;
    expect(initialStatus).toContain('꺼짐(off)');
    const jev = initialStatus?.includes('분류기: Jev');
    await command('shadow');
    await $.prompt.submit({ text: 'RUNTIME_CANARY', origin: { kind: 'composer' }, wait: false });
    const input = { turnId: 'runtime-turn', index: 0, model: 'claude-opus-5-5', effort: 'high' as const, messageCount: 1 };
    const stream = $.turn.step(input);
    for await (const chunk of stream) void chunk;
    await stream.result;
    expect(requests).toEqual([input]);
    expect(logs).toHaveLength(0);
    const completed = await $.turn.complete({ turnId: 'runtime-turn', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' });
    expect(completed.text).toBe('done');
    expect(logs).toHaveLength(1);
    expect(processes).toBe(jev ? 1 : 0);
    expect(logs[0]).toContain(jev ? 'Jev.shadow(): high → low' : 'fake.shadow(): high 유지(고정값)');
    expect(logs[0]).toContain(' · 0ms');
    expect(logs.join('')).not.toContain('RUNTIME_CANARY');
    // enforce rewrites effort for the downstream request of this turn only.
    expect((await command('enforce')).text).toContain('적용(enforce)');
    logs.length = 0;
    await $.prompt.submit({ text: 'RUNTIME_CANARY', origin: { kind: 'composer' }, wait: false });
    const enforced = $.turn.step(input);
    for await (const chunk of enforced) void chunk;
    await enforced.result;
    expect(requests).toHaveLength(2);
    expect((requests[1] as { effort: string }).effort).toBe(jev ? 'low' : 'high');
    await $.turn.complete({ turnId: 'runtime-turn', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' });
    expect(logs[0]).toContain(jev ? 'Jev.enforce(): high → low 적용' : 'fake.enforce(): high 유지(고정값)');
    expect(processes).toBe(jev ? 2 : 0);
    // One local usage line per routed turn, with decisions but no prompt text.
    expect(usageLines.map(line => line.mode)).toEqual(['shadow', 'enforce']);
    expect(usageLines[1].applied).toBe(jev ? 'low' : null);
    expect(usageLines[0].project).toBe('/offline-no-sdd');
    // The report command resolves the script from the loaded plugin root.
    expect((await command('report')).text).toBe('REPORT_TABLE');
  });

  test('a turn.start that arrives after prompt.submit resolved still routes its prompt', async ($, on) => {
    mock.clock(on);
    mock.store(on);
    on('session.id', () => ({ value: 'RUNTIME_CONVERSATION' }));
    const requests: { effort?: unknown }[] = [];
    const logs: string[] = [];
    on('process.run', ($, e) => (e.argv[1].endsWith('/scripts/usage.mjs')
      ? { value: { exitCode: 0, stdout: '', stderr: '' } }
      : { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, decision: {
        provider: 'jev', choice: 'low', confidence: 0.8, contextScore: 0.9, riskScore: 0.1,
      } }), stderr: '' } }));
    on('session.start', ($, e) => ({ cwd: e.cwd }));
    on('command.register', ($, e) => ({ value: { command: e.name } }));
    on('ui.status', () => ({ value: undefined }));
    on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined }; });
    on('turn.start', ($, e) => ({ turnId: e.turnId }));
    on('turn.complete', ($, e) => ({ text: e.answer }));
    // The engine resolves the submission first; another plugin's async
    // turn.start hook delivers this plugin's turn.start afterwards.
    on('prompt.submit', ($, e) => ({ text: e.text, origin: e.origin }));
    on('turn.step', async function* ($, e) {
      requests.push(e);
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null };
    });
    await $.session.start({ cwd: '/offline-no-sdd', surface: 'terminal', isInteractive: true });
    const command = (args: string) => $.command.run({ command: 'jet-router', args, origin: { kind: 'composer' } });
    const jev = (await command('status')).text?.includes('분류기: Jev');
    await command('enforce');
    logs.length = 0;
    await $.prompt.submit({ text: 'RUNTIME_CANARY', origin: { kind: 'composer' }, wait: false });
    await $.turn.start({ turnId: 'late-turn', text: 'RUNTIME_CANARY' });
    const stream = $.turn.step({ turnId: 'late-turn', index: 0, model: 'claude-opus-5-5', effort: 'high' as const, messageCount: 1 });
    for await (const chunk of stream) void chunk;
    await stream.result;
    expect(requests[0].effort).toBe(jev ? 'low' : 'high');
    await $.turn.complete({ turnId: 'late-turn', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' });
    expect(logs[0]).toContain(jev ? 'Jev.enforce(): high → low 적용' : 'fake.enforce(): high 유지(고정값)');
    expect(logs[0]).not.toContain('대기 중 입력');
  });

  test('a call to a configured MCP server locks the conversation and passes through unchanged', { options: { lockServers: 'ops-logs' } }, async ($, on) => {
    mock.clock(on);
    mock.store(on);
    on('session.id', () => ({ value: 'RUNTIME_CONVERSATION' }));
    const requests: { effort?: unknown }[] = [];
    const logs: string[] = [];
    const prompts: string[] = [];
    on('process.run', ($, e) => {
      if (e.argv[1].endsWith('/scripts/usage.mjs')) return { value: { exitCode: 0, stdout: '', stderr: '' } };
      prompts.push(JSON.parse(e.init?.stdin ?? '{}').routingInput.prompt);
      return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, decision: {
        provider: 'jev', choice: 'low', confidence: 0.8, contextScore: 0.9, riskScore: 0.1,
      } }), stderr: '' } };
    });
    on('session.start', ($, e) => ({ cwd: e.cwd }));
    on('command.register', ($, e) => ({ value: { command: e.name } }));
    on('ui.status', () => ({ value: undefined }));
    on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined }; });
    on('turn.start', ($, e) => ({ turnId: e.turnId }));
    on('turn.complete', ($, e) => ({ text: e.answer }));
    on('prompt.submit', ($, e) => ({ text: e.text, origin: e.origin }));
    on('turn.step', async function* ($, e) {
      requests.push(e);
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null };
    });
    on('tool.call', ($, e) => ({ result: { echoed: (e as { query?: string }).query } }));
    await $.session.start({ cwd: '/offline-no-sdd', surface: 'terminal', isInteractive: true });
    const command = (args: string) => $.command.run({ command: 'jet-router', args, origin: { kind: 'composer' } });
    const jev = (await command('status')).text?.includes('분류기: Jev');
    await command('enforce');
    logs.length = 0;
    const turn = async (id: string, text: string) => {
      await $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false });
      await $.turn.start({ turnId: id, text });
      const stream = $.turn.step({ turnId: id, index: 0, model: 'claude-opus-5-5', effort: 'high' as const, messageCount: 1 });
      for await (const chunk of stream) void chunk;
      await stream.result;
      await $.turn.complete({ turnId: id, answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' });
    };
    await turn('before-turn', 'BEFORE_CANARY');
    expect(requests.map(request => request.effort)).toEqual([jev ? 'low' : 'high']);
    expect(prompts).toEqual(jev ? ['BEFORE_CANARY'] : []);
    // Another server's tool does not lock; a configured one does and still runs.
    await $.tool.call({ tool: 'mcp__ops-other__query', query: 'LOOKUP_CANARY' });
    expect(logs.filter(line => line.includes('잠갔어요'))).toHaveLength(0);
    expect((await $.tool.call({ tool: 'mcp__ops-logs__query', query: 'LOOKUP_CANARY' })).result).toEqual({ echoed: 'LOOKUP_CANARY' });
    expect(logs.filter(line => line.includes('잠갔어요'))).toHaveLength(jev ? 1 : 0);
    logs.length = 0;
    await turn('after-turn', 'AFTER_CANARY');
    expect(requests.map(request => request.effort)).toEqual([jev ? 'low' : 'high', 'high']);
    expect(prompts).toEqual(jev ? ['BEFORE_CANARY'] : []);
    expect(logs).toHaveLength(jev ? 0 : 1);
    expect((await command('status')).text).toContain(jev ? '자동 잠금: 켜짐 — 운영 데이터 조회' : '수동 잠금: 꺼짐');
    expect(logs.join('')).not.toContain('AFTER_CANARY');
  });
});
