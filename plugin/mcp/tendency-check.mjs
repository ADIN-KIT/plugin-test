// 자동 저장할 노하우에 이번 업무의 사실(계약 조건, 사람 이름, 캠페인명)이 남았는지 보는 보수 규칙(#469 리뷰 1).
// 걸리면 일반화하지 않고 저장을 거절해 경향으로 다시 요약하게 한다. 서버 RuleTendencyCheck와 같은 규칙 파일을 쓴다.
// 나중에 외부 검출 라이브러리로 바꿀 수 있게 findUnsafe 하나로 모은다.
import fs from 'node:fs';

// 규칙 목록. be/src/main/resources/memory-guard-rules.json과 같은 파일이어야 한다(examples/test/plugin.test.mjs가 비교).
const RULES = JSON.parse(fs.readFileSync(new URL('./memory-guard-rules.json', import.meta.url), 'utf8'));
const TOKEN = '[가-힣A-Za-z0-9]', QUOTES = '"\'“”‘’「」『』';
const alternatives = words => words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

const CONTRACT = new RegExp(alternatives(RULES.contractWords));
// 성 + 두 글자 + 조사. "님"은 띄어 쓸 수 있고 뒤에 조사가 붙는다. 조사 뒤나 이름 앞이 한글이면 낱말 중간이라 보지 않는다.
const NAME = new RegExp(`(?<![가-힣])([${RULES.surnames.join('')}][가-힣]{2})(?:\\s?(?:${alternatives(RULES.titleParticles)})|(?:${alternatives(RULES.nameParticles)})(?![가-힣]))`, 'g');
const CAMPAIGN = new RegExp(`(?<!${TOKEN})(${TOKEN}{1,20})[${QUOTES}]?\\s?(?:${alternatives(RULES.campaignWords)})`, 'g');

// "이미지", "안에서" 같은 낱말과 "강조하는"처럼 동사 줄기로 끝나는 말이 아니면 이름으로 짐작한다.
const guessedName = w => !RULES.notNames.includes(w) && !RULES.notNameEndings.some(end => w.endsWith(end));
// 일반적인 수식어("이번", "검색광고")나 관형형·조사로 끝나는 말("진행한", "캠페인의")이 아니면 고유한 캠페인 이름으로 본다.
const properCampaignName = w => !RULES.notCampaignNames.includes(w) && !RULES.campaignWords.includes(w) && !RULES.genericEndings.some(end => w.endsWith(end));
const found = (pattern, text, unsafe) => [...text.matchAll(pattern)].some(m => unsafe(m[1]));

// 걸린 분류를 계약 조건, 사람 이름, 캠페인명 순서로 돌려준다. 없으면 빈 배열이다.
export function findUnsafe(fields) {
  const texts = fields.filter(t => typeof t === 'string');
  const kinds = [];
  if (texts.some(t => CONTRACT.test(t))) kinds.push('계약 조건');
  if (texts.some(t => found(NAME, t, guessedName))) kinds.push('사람 이름');
  if (texts.some(t => found(CAMPAIGN, t, properCampaignName))) kinds.push('캠페인명');
  return kinds;
}
