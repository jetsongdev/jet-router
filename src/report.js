import { belowApplyProbability, MIN_APPLY_PROBABILITY } from './policy.js';

// Only normalized router records reach these formatters, never provider text.
// Same shape as the Codex MCP shadow messages (mcp/shadow.mjs) minus the
// [jet-router] tag: Claude Code already prefixes plugin output with `jet-router:`.
export function summary(record, outcome) {
  const provider = record.provider === 'jev' ? 'Jev' : 'fake';
  const skipped = {
    'no-consent': '전송 미동의',
    'missing-key': 'API 키 누락 또는 형식 오류',
    busy: '이전 분류 진행 중',
    redirect: 'redirect 차단',
    'http-error': 'API 오류',
    'response-too-large': '응답 크기 초과',
    'invalid-input': '입력 형식 오류',
    timeout: '시간 초과',
    'provider-error': '분류 실패',
    'invalid-response': '응답 형식 오류',
    correlation: '요청 연결 불확실',
    overlap: '입력 겹침',
    queued: '대기 중 입력',
    attachment: '첨부 포함',
    'hidden-context': '숨은 문맥 포함',
    empty: '빈 입력',
    'too-long': '6,000자 초과',
    command: '스킬·명령 입력',
    rewritten: '입력 변경됨',
    max: 'max 보호',
    unsupported: 'effort 미지원',
  }[record.reasonCode];
  const parts = [];
  const mode = record.mode === 'enforce' ? 'enforce' : 'shadow';
  if (skipped) {
    parts.push(`${provider} 생략: ${skipped}`, mode);
  } else {
    const original = record.original === 'unsupported' ? '미확인' : record.original;
    // A recommendation equal to the current effort changes nothing, so it reads as keep.
    const unchanged = record.recommendation === 'keep' || record.recommendation === record.original;
    const gated = record.mode === 'enforce' && !unchanged && belowApplyProbability(record.probability);
    const percentage = record.probability === undefined ? ''
      : ` (${Math.round(record.probability * 100)}%${gated ? ` < ${Math.round(MIN_APPLY_PROBABILITY * 100)}%` : ''})`;
    const fixture = provider === 'fake' ? '(고정값)' : '';
    const target = unchanged ? `${original} 유지` : `${original} → ${record.recommendation}`;
    const applied = record.applied ? ' 적용' : record.holdout ? ' 대조군 미적용' : gated ? ' 확률 미달 미적용' : '';
    parts.push(`${provider}.${mode}(): ${target}${applied}${fixture}${percentage}`);
    if (record.latencyMs !== null) parts.push(`${Math.round(record.latencyMs)}ms`);
    if (record.original !== record.forwarded) {
      parts.push(`마지막 요청 ${record.forwarded === 'unsupported' ? '확인 불가' : record.forwarded}`);
    }
    if (record.yielded) parts.push('사용자 변경으로 적용 중단');
  }
  const ending = { aborted: '중단', error: '오류', refusal: '거절' }[outcome];
  if (ending) parts.push(ending);
  return parts.join(' · ');
}

const LOCK_REASONS = {
  manual: '직접 잠금',
  query: '운영 데이터 조회',
  folder: '자동 잠금 폴더에서 시작',
  fork: '다른 대화에서 갈라져 나옴',
  unreadable: '잠금 기록을 읽지 못함',
  checking: '잠금 기록 확인 중',
};

export const UNSAVED_NOTICE = '잠금을 저장하지 못했어요 · 지금은 잠겨 있지만, 이 대화를 다시 열면 풀릴 수 있어요';

export const QUERY_LOCK_NOTICE = '운영 데이터를 조회해 이 세션을 잠갔어요 · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock';

// The conversation changed and the new one is locked.
export function lockedNotice(reason) {
  return `이 세션은 잠겨 있어요(${LOCK_REASONS[reason]}) · 입력을 밖으로 보내지 않음 · 풀기: /jet-router unlock`;
}

export function sessionNotice(mode, provider, lock = null) {
  const classifier = provider === 'jev' ? 'Jev' : 'fake(외부 전송 없음)';
  if (lock && mode !== 'off') return `세션 시작 · ${mode === 'enforce' ? '적용(enforce)' : '관찰(shadow)'} · ${classifier} · 잠김(${LOCK_REASONS[lock]}) · 풀기: /jet-router unlock`;
  if (mode === 'shadow') return `세션 시작 · 관찰(shadow) · ${classifier} · 적용: /jet-router enforce`;
  if (mode === 'enforce') return `세션 시작 · 적용(enforce) · ${classifier} · 관찰만: /jet-router shadow · 끄기: /jet-router off`;
  return `세션 시작 · 꺼짐(off) · ${classifier} · 켜기: /jet-router shadow(관찰) · enforce(적용)`;
}

// lock: the reason a session is locked, null when open; true and false still
// mean a manual lock and none.
const NOT_SAVED = '저장하지 못함(다시 열면 풀릴 수 있음)';

// unsaved: the lock could not be stored.
export function status(mode, lock, lastSummary, provider = 'fake', cloudConsent = false, sendContext = false, rules = undefined, unsaved = false) {
  const locked = Boolean(lock);
  const manual = lock === true || lock === 'manual';
  const waiting = [rules?.servers?.length ? `서버 ${rules.servers.join(', ')}` : '', rules?.folders?.length ? `폴더 ${rules.folders.join(', ')}` : ''].filter(Boolean);
  return [
    `모드: ${{ off: '꺼짐(off)', shadow: '관찰(shadow) — 추천만 표시', enforce: '적용(enforce) — 추천 effort를 해당 턴에만 적용' }[mode]}`,
    provider === 'jev'
      ? `분류기: Jev · 외부 전송: ${cloudConsent ? (mode !== 'off' && !locked ? '허용(분류 대상 입력)' : '중지(동의됨)') : '차단(미동의)'}`
      : '분류기: fake(고정 테스트 결과) · 외부 전송: 없음',
    ...(provider === 'jev' ? [`전송 대상: api.typesafe.ai · ${sendContext ? '현재 프롬프트·effort·직전 턴(프롬프트 앞부분·답변 끝부분, 2,000자 이내)' : '현재 프롬프트·effort만 전송'}`,
      '취소 한계: 대기 종료 후에도 이미 시작한 요청·비용이 남을 수 있음'] : []),
    `수동 잠금: ${manual ? `켜짐 — 분류 일시 정지${unsaved ? ` · ${NOT_SAVED}` : ''}` : '꺼짐'}`,
    ...(provider === 'jev' ? [locked && !manual ? `자동 잠금: 켜짐 — ${LOCK_REASONS[lock]}${unsaved ? ` · ${NOT_SAVED}` : ''} · 풀기: /jet-router unlock`
      : waiting.length ? `자동 잠금: 대기 — ${waiting.join(' · ')}` : '자동 잠금: 설정 없음'] : []),
    `effort 자동 변경: ${mode === 'enforce' ? (locked ? '잠금으로 정지' : '켜짐 — 해당 턴과 그 턴의 subagent만, max 제외, 턴 도중 /effort 변경 시 양보') : '꺼짐 — 켜기: /jet-router enforce'}`,
    `최근 완료: ${lastSummary ?? '없음'}`,
    '부족 표시: /jet-router flag',
  ].join('\n');
}
