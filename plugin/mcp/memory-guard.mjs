// 노하우를 서버로 보내기 전에 이번 업무에만 해당하는 정보와 개인정보를 지우거나 일반화한다(docs/contracts/memories.md "저장 전 검사", #469).
// 서버도 받은 뒤 민감정보를 다시 검사한다. 여기서는 서버의 검사가 모르는 이번 업무의 사실(수치, 일정, 캠페인명, 소재 ID)까지 맡는다.
// 계약 조건, 추정 이름, 따옴표 없는 캠페인명은 일반화하지 않고 unsafe로 돌려줘 저장을 거절한다(tendency-check.mjs, 리뷰 1).
import { findUnsafe } from './tendency-check.mjs';
// 정규식은 Claude가 경향 한 줄로 바꿔 쓰는 지시를 돕는 안전망이고, 원문을 보내지 않는 것이 첫 번째 경계다.

// 사람 이름으로 보지 않는 호칭 앞말. "광고주님"을 "담당자"로 바꾸면 경향의 뜻이 바뀐다.
const NOT_PERSON = new Set(['고객', '광고주', '담당자', '사용자', '회원', '작성자', '구성원', '팀원', '상대방', '메인테이너', '대행사', '매체사']);
const TITLES = '님|씨|대리|과장|차장|부장|팀장|매니저|사원|주임|책임|선임|수석|이사|대표|실장|본부장|파트장';
const QUOTES = '"\'“”‘’「」『』<>《》';
const PERIOD = '\\s*(?:억|천만|백만|만)?\\s*';
// 날짜 뒤의 "까지", "부터"도 함께 지운다.
const UNTIL = '(?:\\s*(?:까지|부터))?';
// 호칭 뒤에 올 수 있는 조사. "대표적인"의 "대표"처럼 호칭이 아닌 낱말은 바꾸지 않는다.
const PARTICLE = '(?=$|[^가-힣]|[은는이가을를의에께도와과랑]|에게|한테)';

// [분류, 표현, 바꿀 말]. 바꿀 말이 함수면 맞은 글자를 받아 바꿀 말을 돌려준다. 글이 바뀌지 않으면 지운 것으로 세지 않는다.
const RULES = [
  ['연락처', /[\w.+-]+@[\w-]+\.[\w.]+/g, ''],
  ['연락처', /(?<!\d)0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)/g, ''],
  ['소재 ID', /(?:소재|광고|캠페인|광고\s?그룹|키워드|크리에이티브)\s*(?:ID|아이디|번호)\s*[:#]?\s*[\w-]+/gi, ''],
  ['소재 ID', /(?<![\w.])\d{6,}(?![\w.])/g, ''],
  ['일정', new RegExp(`\\d{4}\\s*[-./년]\\s*\\d{1,2}\\s*[-./월]\\s*\\d{1,2}\\s*일?${UNTIL}`, 'g'), ''],
  ['일정', new RegExp(`\\d{1,2}\\s*월\\s*\\d{1,2}\\s*일${UNTIL}`, 'g'), ''],
  ['일정', /(?<![\d./])\d{1,2}\/\d{1,2}(?![\d/])/g, ''],
  // "시안", "시간", "시즌"은 일정이 아니다.
  ['일정', /(?:오전|오후)?\s*(?<![\d.])\d{1,2}\s*시(?![간안즌리작])(?:\s*\d{1,2}\s*분)?/g, ''],
  ['일정', /(?:이번|다음|지난)\s*(?:주|달)\s*[월화수목금토일]요일(?:까지)?|(?:오늘|내일|모레)까지/g, ''],
  ['수치', new RegExp(`\\d[\\d,.]*${PERIOD}(?:원|달러|USD|KRW)`, 'gi'), '일정 금액'],
  ['수치', /\d+(?:\.\d+)?\s*%p?/g, '일정 비율'],
  ['수치', /\d+(?:\.\d+)?\s*배/g, '몇 배'],
  ['수치', /(CTR|CVR|ROAS|ROI|CPC|CPM|CPA|CPV|노출|클릭|전환|매출|예산|도달|조회)\s*(?:수|율|률)?\s*[:은는이가]?\s*\d[\d,.]*(?:\s*(?:회|건|명))?/gi, '$1'],
  ['캠페인명', new RegExp(`[${QUOTES}][^${QUOTES}]{1,40}[${QUOTES}]\\s*(캠페인|프로모션|이벤트)`, 'g'), '특정 $1'],
  ['캠페인명', /[\w가-힣-]*\d[\w가-힣-]*\s*(캠페인|프로모션|이벤트)/g, '특정 $1'],
  ['사람 이름', new RegExp(`([가-힣]{2,4})\\s?(?:${TITLES})${PARTICLE}`, 'g'), (found, name) => NOT_PERSON.has(name) ? found : '담당자'],
];

// 일반화하며 넣은 말은 남은 경향으로 세지 않는다.
const PLACEHOLDERS = /일정 금액|일정 비율|몇 배|특정 (?:캠페인|프로모션|이벤트)|담당자|이 광고주/g;
// 일반화한 뒤 남은 글자(글자와 숫자)가 이보다 적으면 남는 경향이 없다고 보고 보내지 않는다. 제목은 "컷 수"처럼 짧을 수 있다.
const MIN_TEXT_LETTERS = 6, MIN_TITLE_LETTERS = 2;

function scrub(value, removed) {
  if (typeof value !== 'string') return value;
  let text = value;
  for (const [kind, pattern, to] of RULES) {
    const next = text.replace(pattern, to);
    if (next !== text) removed.add(kind);
    text = next;
  }
  return text.replace(/\(\s*\)/g, '').replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').trim();
}

const letters = text => (text ?? '').replace(PLACEHOLDERS, '').replace(/[^\p{L}\p{N}]/gu, '').length;

// 지운 분류(removed)와 함께 보낼 제목, 내용, 태그를 돌려준다. 제목이나 내용에 남는 경향이 없으면 empty다.
// unsafe는 지우지 않고 남은 이번 업무의 사실 분류이고, 있으면 보내지 않는다.
// 태그는 일반화하면 태그 규칙(공백 없음)에 맞지 않으므로 바뀐 태그를 뺀다.
export function guardMemory({ title, text, tags }) {
  const removed = new Set();
  const safeTitle = scrub(title, removed), safeText = scrub(text, removed);
  const safeTags = (tags ?? []).filter(tag => scrub(tag, removed) === String(tag).trim());
  const empty = letters(safeTitle) < MIN_TITLE_LETTERS || letters(safeText) < MIN_TEXT_LETTERS;
  return { title: safeTitle, text: safeText, tags: safeTags, removed: [...removed], empty, unsafe: findUnsafe([safeTitle, safeText, ...safeTags]) };
}
