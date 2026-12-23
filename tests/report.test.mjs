import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summary, status, sessionNotice, lockedNotice } from '../src/report.js';
import { lockRules } from '../src/lock.js';

const record = { original: 'high', forwarded: 'high', recommendation: 'low', reasonCode: 'shadow', latencyMs: 12 };

test('summary separates recommendation from unchanged effort and labels the fixture', () => {
  assert.equal(summary(record, 'answer'), 'fake.shadow(): high → low(고정값) · 12ms');
  assert.equal(summary({ ...record, recommendation: 'keep' }), 'fake.shadow(): high 유지(고정값) · 12ms');
  assert.equal(summary({ ...record, forwarded: 'medium' }), 'fake.shadow(): high → low(고정값) · 12ms · 마지막 요청 medium');
});

test('missing recommendations and skipped classification never look like successful recommendations', () => {
  assert.match(summary({ ...record, recommendation: 'keep', reasonCode: 'context' }), /fake\.shadow\(\): high 유지\(고정값\)/);
  assert.equal(summary({ ...record, reasonCode: 'timeout' }), 'fake 생략: 시간 초과 · shadow');
  assert.match(summary({ ...record, reasonCode: 'provider-error' }), /fake 생략: 분류 실패 · shadow/);
  const skipped = summary({ ...record, original: 'max', forwarded: 'max', reasonCode: 'max', latencyMs: null });
  assert.equal(skipped, 'fake 생략: max 보호 · shadow');
  assert.ok(!skipped.includes('ms'));
  const unsupported = summary({ ...record, original: 'unsupported', forwarded: 'unsupported', reasonCode: 'unsupported', latencyMs: null });
  assert.equal(unsupported, 'fake 생략: effort 미지원 · shadow');
  assert.ok(!unsupported.includes('unsupported'));
});

test('status explains current mode and keeps the previous result explicitly historical', () => {
  const text = status('off', true, summary(record));
  assert.match(text, /꺼짐\(off\)/);
  assert.match(text, /수동 잠금: 켜짐/);
  assert.match(text, /최근 완료: fake\.shadow\(\)/);
  assert.match(text, /외부 전송: 없음/);
  assert.match(status('shadow', false), /최근 완료: 없음/);
});

test('Jev status distinguishes consent from activity and marks recommendations unevaluated', () => {
  assert.match(status('shadow', false, undefined, 'jev', false), /차단\(미동의\)/);
  assert.match(status('off', false, undefined, 'jev', true), /중지\(동의됨\)/);
  assert.match(status('shadow', true, undefined, 'jev', true), /중지\(동의됨\)/);
  assert.match(status('shadow', false, undefined, 'jev', true), /허용\(분류 대상 입력\)/);
  assert.equal(summary({ ...record, provider: 'jev', reasonCode: 'unevaluated' }), 'Jev.shadow(): high → low · 12ms');
  assert.equal(summary({ ...record, provider: 'jev', reasonCode: 'unevaluated', probability: 0.704 }), 'Jev.shadow(): high → low (70%) · 12ms');
  assert.equal(summary({ ...record, provider: 'jev', recommendation: 'keep', reasonCode: 'unevaluated', probability: 0.66 }), 'Jev.shadow(): high 유지 (66%) · 12ms');
  assert.equal(summary({ ...record, mode: 'enforce', provider: 'jev', reasonCode: 'unevaluated', applied: 'low', probability: 0.71 }), 'Jev.enforce(): high → low 적용 (71%) · 12ms');
  assert.equal(summary({ ...record, mode: 'enforce', provider: 'jev', reasonCode: 'timeout', latencyMs: null }), 'Jev 생략: 시간 초과 · enforce');
  assert.equal(summary({ ...record, provider: 'jev', reasonCode: 'no-consent', latencyMs: null }), 'Jev 생략: 전송 미동의 · shadow');
  assert.equal(summary({ ...record, provider: 'jev', reasonCode: 'correlation', latencyMs: null }, 'aborted'), 'Jev 생략: 요청 연결 불확실 · shadow · 중단');
  assert.equal(summary({ ...record, provider: 'jev', reasonCode: 'command', latencyMs: null }), 'Jev 생략: 스킬·명령 입력 · shadow');
});

test('enforce summary marks a candidate held back by the probability gate', () => {
  const gated = { ...record, mode: 'enforce', provider: 'jev', reasonCode: 'unevaluated', probability: 0.48 };
  assert.equal(summary(gated, 'answer'), 'Jev.enforce(): high → low 확률 미달 미적용 (48% < 70%) · 12ms');
  assert.equal(summary({ ...gated, mode: 'shadow' }, 'answer'), 'Jev.shadow(): high → low (48%) · 12ms');
});

test('a recommendation equal to the current effort reads as keep, never as gated', () => {
  const same = { ...record, mode: 'enforce', provider: 'jev', reasonCode: 'unevaluated', recommendation: 'high', probability: 0.44 };
  assert.equal(summary(same, 'answer'), 'Jev.enforce(): high 유지 (44%) · 12ms');
});

test('Jev status shows why a session is locked automatically, or what auto-lock waits for', () => {
  const rules = lockRules({ lockServers: 'ops-logs, mcp__ops-db__*', lockFolders: 'ops-notes' });
  const jev = (lock, given = rules) => status('shadow', lock, undefined, 'jev', true, false, given);
  assert.match(jev('query'), /\n수동 잠금: 꺼짐\n자동 잠금: 켜짐 — 운영 데이터 조회 · 풀기: \/jet-router unlock\n/);
  assert.match(jev('folder'), /자동 잠금: 켜짐 — 자동 잠금 폴더에서 시작 · 풀기/);
  assert.match(jev('fork'), /자동 잠금: 켜짐 — 다른 대화에서 갈라져 나옴/);
  assert.match(jev('unreadable'), /자동 잠금: 켜짐 — 잠금 기록을 읽지 못함/);
  assert.match(jev('checking'), /자동 잠금: 켜짐 — 잠금 기록 확인 중/);
  assert.match(jev(null), /수동 잠금: 꺼짐\n자동 잠금: 대기 — 서버 ops-logs, ops-db · 폴더 ops-notes\n/);
  assert.match(jev('manual'), /수동 잠금: 켜짐 — 분류 일시 정지\n자동 잠금: 대기 — 서버/);
  assert.match(jev(true), /수동 잠금: 켜짐/);
  assert.match(jev(null, lockRules({ lockServers: 'ops-logs' })), /자동 잠금: 대기 — 서버 ops-logs\n/);
  assert.match(jev(null, lockRules({ lockFolders: 'ops-notes' })), /자동 잠금: 대기 — 폴더 ops-notes\n/);
  assert.match(jev(null, lockRules({})), /자동 잠금: 설정 없음/);
  assert.match(status('shadow', null, undefined, 'jev', true), /자동 잠금: 설정 없음/);
  assert.match(jev('query'), /외부 전송: 중지\(동의됨\)/);
});

test('Jev status says when a lock could not be stored, on the line that is on', () => {
  const unsaved = (lock, saved = true) => status('enforce', lock, undefined, 'jev', true, false, lockRules({}), saved);
  assert.match(unsaved('query'), /자동 잠금: 켜짐 — 운영 데이터 조회 · 저장하지 못함\(다시 열면 풀릴 수 있음\) · 풀기: \/jet-router unlock/);
  assert.match(unsaved('manual'), /수동 잠금: 켜짐 — 분류 일시 정지 · 저장하지 못함\(다시 열면 풀릴 수 있음\)\n자동 잠금: 설정 없음/);
  assert.doesNotMatch(unsaved('query', false), /저장하지 못함/);
  assert.doesNotMatch(unsaved(null), /저장하지 못함/);
});

test('fake status is the same text with or without auto-lock rules', () => {
  const rules = lockRules({ lockServers: 'ops-logs', lockFolders: 'ops-notes' });
  for (const lock of [null, false, true, 'manual']) {
    for (const mode of ['off', 'shadow', 'enforce']) {
      const plain = status(mode, lock, undefined, 'fake');
      assert.equal(status(mode, lock, undefined, 'fake', false, false, rules), plain);
      assert.doesNotMatch(plain, /자동 잠금/);
    }
  }
});

test('notices name the reason, and only a locked session changes the start notice', () => {
  assert.equal(lockedNotice('query'), '이 세션은 잠겨 있어요(운영 데이터 조회) · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock');
  assert.equal(lockedNotice('fork'), '이 세션은 잠겨 있어요(다른 대화에서 갈라져 나옴) · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock');
  assert.equal(sessionNotice('enforce', 'jev', 'folder'), '세션 시작 · 적용(enforce) · Jev · 잠김(자동 잠금 폴더에서 시작) · 풀기: /jet-router unlock');
  assert.equal(sessionNotice('shadow', 'jev', 'unreadable'), '세션 시작 · 관찰(shadow) · Jev · 잠김(잠금 기록을 읽지 못함) · 풀기: /jet-router unlock');
  assert.equal(sessionNotice('off', 'jev', 'query'), sessionNotice('off', 'jev'));
  for (const mode of ['off', 'shadow', 'enforce']) for (const provider of ['fake', 'jev']) {
    assert.equal(sessionNotice(mode, provider, null), sessionNotice(mode, provider));
  }
  assert.equal(sessionNotice('shadow', 'jev'), '세션 시작 · 관찰(shadow) · Jev · 적용: /jet-router enforce');
});
