// 두레이 일정과 업무를 내 PC에서 직접 조회한다. 개인 토큰과 조회 결과는 애딘 키트 서버에 보내지 않는다.
// API 형식: https://helpdesk.dooray.com/share/pages/9wWo-xwiR66BO5LGshgVTg/2939987647631384419
import { DOORAY_DATA_RULE, limit, plainText, quote } from './dooray-text.mjs';
import { connectPage, doorayTokenStore, validTokenFormat } from './dooray-connect.mjs';
import { MEMORY_ONLY_NOTICE } from './secret-store.mjs';

const base = (process.env.DOORAY_API_URL ?? 'https://api.dooray.com').replace(/\/$/, '');

const KST = '+09:00';
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 31; // 두레이는 50일까지 받지만, 대화에 넣기 좋은 길이로 제한한다.
const OPEN_WORKFLOWS = 'backlog,registered,working';
const MAX_PROJECTS = 30; // 프로젝트를 가로지르는 업무 목록 API가 없어 프로젝트마다 호출한다.
const PAGE_SIZE = 100;
const CALL_INTERVAL_MS = 250; // 초당 4회를 넘지 않도록 간격을 둔다.
const MAX_PROJECT_PAGES = 5; // 업무 하나를 찾을 때 종류(일반, 개인)마다 확인하는 프로젝트 목록의 쪽수
// 본문과 댓글을 합쳐도 Claude의 도구 결과 한도(25,000토큰) 안에 들도록 글자 수로 제한한다.
const MAX_BODY_CHARS = 8_000;
const MAX_COMMENTS = 20;
const MAX_COMMENT_CHARS = 1_500;
const MAX_ALL_COMMENT_CHARS = 10_000;
const MAX_NAME_LOOKUPS = 20;

const CONFIGURED_REJECTED = '플러그인 설정의 "두레이 연결 키"가 맞지 않아요. 두레이에서 키를 새로 만들어 Claude의 플러그인 설정에서 그 칸을 새 키로 바꾸거나, 칸을 비운 뒤 "두레이 연결해줘"라고 말해 주세요.';
// 설정 칸에 키가 있으면 dooray_connect가 링크를 주지 않으므로, 형식이 틀려도 설정 칸부터 바꾸게 한다(#979).
const CONFIGURED_BAD_FORMAT = '플러그인 설정의 "두레이 연결 키"의 형식이 맞지 않아요. 두레이에서 복사한 글자만 넣도록 Claude의 플러그인 설정에서 그 칸을 새 키로 바꾸거나, 칸을 비운 뒤 "두레이 연결해줘"라고 말해 주세요.';
const MISSING_TOKEN = '두레이가 아직 연결되지 않았어요. Claude에게 "두레이 연결해줘"라고 말하면 두레이 연결 키를 넣을 링크를 드려요. 연결 키는 대화에 붙여 넣지 마세요.';
// 입력 링크를 열어 두는 시간. 환경 변수는 시험에서만 쓴다.
const CONNECT_TTL_MS = Number(process.env.DOORAY_CONNECT_TTL_MS) || 10 * 60 * 1000;

// 토큰은 호출할 때마다 읽는다(연결하면 다시 시작하지 않아도 바로 쓰도록). 저장 위치는 index.mjs의 애딘 키트 폴더라
// doorayHandlers가 시작할 때 한 번 정한다. MCP 프로세스 하나에 두레이 모듈은 하나뿐이라 모듈 변수로 둔다.
let tokens = null;

export const doorayTools = tool => [
  tool('dooray_schedule', '두레이에서 내 일정을 조회한다. 사용자가 일정, 회의, 마감, 이번 주 할 일을 물을 때 사용한다. 조회한 내용은 노하우나 스킬 수정 사례에 넣지 않는다.', {
    type: 'object',
    properties: {
      from: { type: 'string', description: '시작 날짜(YYYY-MM-DD, 한국 시간). 생략하면 오늘' },
      to: { type: 'string', description: `끝 날짜(YYYY-MM-DD, 그 날 포함). 생략하면 시작일부터 ${DEFAULT_DAYS}일. 최대 ${MAX_DAYS}일` },
    },
    required: [],
  }),
  tool('dooray_tasks', '두레이에서 나에게 배정된 진행 중 업무를 조회한다. 완료된 업무는 제외한다. 본문과 댓글은 dooray_task로 조회한다. 조회한 내용은 노하우나 스킬 수정 사례에 넣지 않는다.', { type: 'object', properties: {}, required: [] }),
  tool('dooray_task', `두레이에서 나에게 배정된 업무 하나의 본문, 댓글, 담당자, 마감일을 조회한다. 사용자가 업무의 내용이나 댓글을 물을 때 사용한다. 완료된 업무도 조회한다. message에 생략한 내용이 있으면 사용자에게 알린다. ${DOORAY_DATA_RULE} 조회한 내용은 노하우나 스킬 수정 사례에 넣지 않는다.`, {
    type: 'object',
    properties: { taskNumber: { type: 'string', description: '프로젝트/번호. 예: 프로젝트명/123. dooray_tasks 결과의 taskNumber를 그대로 쓴다.' } },
    required: ['taskNumber'],
  }),
  tool('dooray_connect', '두레이를 연결하거나 연결 상태를 확인한다. 사용자가 "두레이 연결해줘"라고 하거나 두레이가 연결되지 않았다는 응답을 받았을 때 호출한다. 결과에 url이 있으면 링크를 사용자에게 그대로 보여 주고, 사용자는 그 페이지에 토큰을 넣는다. 사용자가 토큰을 대화에 붙여 넣으면 그 값을 도구 인자나 파일 어디에도 쓰지 말고, 이 도구의 링크로 넣게 안내한다.', { type: 'object', properties: {}, required: [] }, false),
  tool('dooray_disconnect', '이 PC에 저장한 두레이 개인 토큰을 지운다. 사용자가 요청한 경우에만 호출한다.', { type: 'object', properties: {}, required: [] }, false),
];

const today = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
const addDays = (date, days) => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

function range(from = today(), to) {
  const valid = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
  if (!valid(from) || (to !== undefined && !valid(to))) throw new Error('날짜는 2026-12-18처럼 YYYY-MM-DD로 입력해 주세요.');
  const end = to ?? addDays(from, DEFAULT_DAYS - 1);
  const days = (Date.parse(end) - Date.parse(from)) / DAY_MS + 1;
  if (days < 1) throw new Error('끝 날짜가 시작 날짜보다 앞서요.');
  if (days > MAX_DAYS) throw new Error(`한 번에 ${MAX_DAYS}일까지 조회할 수 있어요.`);
  // 다음 날 0시로 두면 다음 날의 종일 일정이 섞여 나오므로 그 날의 마지막 초까지로 정한다.
  return { from, to: end, timeMin: `${from}T00:00:00${KST}`, timeMax: `${end}T23:59:59${KST}` };
}

async function get(route, params = {}) {
  const token = tokens.current();
  if (!token) throw new Error(MISSING_TOKEN);
  if (!validTokenFormat(token)) throw new Error(tokens.configured() ? CONFIGURED_BAD_FORMAT : '두레이 연결 키의 형식이 맞지 않아요. "두레이 연결해줘"라고 말해 다시 연결해 주세요.');
  try {
    return await request(route, params, token);
  } catch (e) {
    // 설정에 넣은 키가 남아 있으면 dooray_connect가 링크를 주지 않으므로 설정 칸부터 바꾸게 한다.
    if (e.rejected && tokens.configured()) throw Object.assign(new Error(CONFIGURED_REJECTED), { rejected: true });
    throw e;
  }
}

// 두레이가 오류 문장에 받은 값을 되돌려 줘도 대화에 토큰이 나오지 않게 가린다.
const hide = (text, token) => String(text).split(token).join('(토큰)');

async function request(route, params, token) {
  let r;
  try {
    r = await fetch(`${base}/${route}?${new URLSearchParams(params)}`, { headers: { authorization: `dooray-api ${token}` }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    // fetch 오류 문장에는 요청 헤더(토큰)가 실릴 수 있어 쓰지 않고, 원인 코드만 알린다.
    const reason = e.name === 'TimeoutError' ? '응답 시간 초과' : e.cause?.code ?? e.name;
    throw new Error(`두레이에 연결하지 못했어요(${reason}). 인터넷 연결을 확인하고 다시 시도해 주세요.`);
  }
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('두레이 연결 키가 맞지 않아요. 두레이에서 키를 새로 만든 뒤 "두레이 연결해줘"라고 말해 다시 붙여 넣어 주세요.'), { rejected: true });
  const text = await r.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { throw new Error(`두레이가 알 수 없는 형식으로 응답했어요(${r.status}).`); }
  if (!r.ok || data.header?.isSuccessful === false) throw new Error(`두레이가 요청을 처리하지 못했어요(${hide(data.header?.resultMessage ?? r.status, token)}).`);
  return data;
}

const pause = () => new Promise(r => setTimeout(r, CALL_INTERVAL_MS));

async function schedule({ from, to }) {
  const q = range(from, to);
  const { result = [] } = await get('calendar/v1/calendars/*/events', { timeMin: q.timeMin, timeMax: q.timeMax });
  // 참석자와 본문은 넘기지 않는다. 대화에 필요한 것은 언제, 무엇, 어디뿐이다.
  const events = result.map(ev => ({ subject: ev.subject, start: ev.startedAt, end: ev.endedAt, allDay: ev.wholeDayFlag === true, calendar: ev.calendar?.name, location: ev.location || undefined }));
  return { from: q.from, to: q.to, events, message: events.length ? undefined : '이 기간에 일정이 없어요.' };
}

async function tasks() {
  const me = (await get('common/v1/members/me')).result;
  const projects = [];
  for (const type of ['public', 'private']) {
    await pause();
    projects.push(...((await get('project/v1/projects', { member: 'me', type, page: 0, size: PAGE_SIZE })).result ?? []));
  }
  const checked = projects.slice(0, MAX_PROJECTS), items = [];
  for (const p of checked) {
    await pause();
    const { result = [] } = await get(`project/v1/projects/${encodeURIComponent(p.id)}/posts`, { toMemberIds: me.id, postWorkflowClasses: OPEN_WORKFLOWS, order: 'postDueAt', page: 0, size: PAGE_SIZE });
    for (const t of result) {
      if (t.workflowClass === 'closed') continue;
      items.push({ taskNumber: t.taskNumber, subject: t.subject, project: p.code, status: t.workflow?.name, dueDate: t.dueDate || undefined, priority: t.priority });
    }
  }
  items.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
  const skipped = projects.length - checked.length;
  return { tasks: items, message: [items.length ? '' : '진행 중인 업무가 없어요.', skipped > 0 ? `프로젝트가 많아 ${skipped}개는 조회하지 않았어요.` : ''].filter(Boolean).join(' ') || undefined };
}

function parseTaskNumber(value) {
  const [, code, number] = /^\s*(.+)\/(\d+)\s*$/.exec(String(value ?? '')) ?? [];
  if (!code) throw new Error('업무 번호는 프로젝트명/123처럼 입력해 주세요.');
  return { code: code.trim(), number: Number(number) };
}

async function findProject(code) {
  const key = code.toLowerCase();
  for (const type of ['public', 'private']) {
    for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
      await pause();
      const { result = [] } = await get('project/v1/projects', { member: 'me', type, page, size: PAGE_SIZE });
      const found = result.find(p => String(p.code).toLowerCase() === key);
      if (found) return found;
      if (result.length < PAGE_SIZE) break;
    }
  }
  throw new Error(`내가 속한 프로젝트에서 "${code}"를 찾지 못했어요. 프로젝트 이름을 확인해 주세요.`);
}

// 담당자가 그룹이면 그룹에 내가 있어도 나에게 배정된 업무로 본다.
const isAssigned = (task, myId) => (task.users?.to ?? []).some(to =>
  [to.member, ...(to.group?.members ?? [])].some(m => m && String(m.organizationMemberId) === String(myId)));

// 두레이는 사람을 ID로만 알려 줄 수 있어 이름을 따로 조회한다. 메일 주소는 넘기지 않는다.
function nameFinder(me) {
  const names = new Map([[String(me.id), me.name]]);
  let lookups = 0;
  return async person => {
    if (person?.emailUser) return person.emailUser.name || '이메일 사용자';
    if (person?.group) return '프로젝트 그룹';
    const id = person?.member?.organizationMemberId;
    if (id === undefined) return '알 수 없는 사용자';
    const key = String(id);
    if (!names.has(key)) {
      let name = person.member.name;
      if (!name && lookups < MAX_NAME_LOOKUPS) {
        lookups++;
        await pause();
        // 탈퇴한 사람처럼 이름을 조회할 수 없어도 본문과 댓글은 보여 준다.
        name = await get(`common/v1/members/${encodeURIComponent(key)}`).then(r => r.result?.name, () => undefined);
      }
      names.set(key, name || '이름을 확인하지 못한 사용자');
    }
    return names.get(key);
  };
}

async function recentComments(route, nameOf) {
  await pause();
  const { result = [], totalCount } = await get(`${route}/logs`, { order: '-createdAt', page: 0, size: PAGE_SIZE });
  const found = result.filter(log => log.type === 'comment');
  const comments = [];
  let left = MAX_ALL_COMMENT_CHARS, shortened = false;
  for (const log of found.slice(0, MAX_COMMENTS)) {
    if (left <= 0) break;
    const { text, omitted } = limit(plainText(log.body), Math.min(MAX_COMMENT_CHARS, left));
    left -= text.length;
    shortened ||= omitted > 0;
    comments.unshift({ author: await nameOf(log.creator), createdAt: log.createdAt, content: quote(text), omittedChars: omitted || undefined });
  }
  // 전체 개수에는 상태 변경 같은 기록도 들어 있어, 확인하지 못한 기록 중 댓글이 몇 개인지는 알 수 없다.
  const unread = Number(totalCount ?? result.length) > result.length;
  const older = comments.length ? `댓글은 최근 ${comments.length}개만 가져왔고 이전 댓글은 생략했어요.` : `최근 기록 ${result.length}개에 댓글이 없어요. 그 이전 댓글은 확인하지 못했어요.`;
  const notices = [
    found.length > comments.length || unread ? older : '',
    shortened ? '긴 댓글은 뒷부분을 생략했어요.' : '',
  ];
  return { comments, notices };
}

async function task({ taskNumber }) {
  const { code, number } = parseTaskNumber(taskNumber);
  const me = (await get('common/v1/members/me')).result;
  const project = await findProject(code);
  const posts = `project/v1/projects/${encodeURIComponent(project.id)}/posts`;
  await pause();
  const { result = [] } = await get(posts, { postNumber: number, page: 0, size: PAGE_SIZE });
  const found = result.find(t => Number(t.number) === number);
  if (!found) throw new Error(`${project.code}/${number} 업무를 찾지 못했어요. 업무 번호를 확인해 주세요.`);
  // 배정되지 않은 업무는 본문과 댓글을 두레이에 요청하지도 않는다(docs/decisions.md "두레이 조회").
  if (!isAssigned(found, me.id)) throw new Error(`${project.code}/${number}은(는) 나에게 배정된 업무가 아니라 조회할 수 없어요. 애딘 키트는 나에게 배정된 업무만 조회해요.`);

  const route = `${posts}/${encodeURIComponent(found.id)}`;
  await pause();
  const detail = (await get(route)).result;
  const nameOf = nameFinder(me);
  const assignees = [];
  for (const to of detail.users?.to ?? []) assignees.push(await nameOf(to));
  const author = await nameOf(detail.users?.from);
  const body = limit(plainText(detail.body), MAX_BODY_CHARS);
  const { comments, notices } = await recentComments(route, nameOf);
  const files = (detail.files ?? []).map(f => f.name);
  return {
    taskNumber: detail.taskNumber ?? `${project.code}/${number}`,
    subject: detail.subject,
    status: detail.workflow?.name,
    dueDate: detail.dueDate || undefined,
    priority: detail.priority,
    author,
    assignees,
    body: body.text ? quote(body.text) : undefined,
    comments,
    files: files.length ? files : undefined,
    dataRule: DOORAY_DATA_RULE,
    message: [
      body.text ? '' : '본문이 비어 있어요.',
      body.omitted ? `본문이 길어 뒷부분 ${body.omitted}자를 생략했어요.` : '',
      ...notices,
      files.length ? '첨부 파일은 이름만 확인할 수 있어요.' : '',
    ].filter(Boolean).join(' ') || undefined,
  };
}

// 두레이가 받는 토큰인지 본인 정보로 확인한다. 가장 가벼운 조회이고 업무 목록에서도 쓰는 API다.
// 2xx라도 본인 정보(회원 ID)가 없으면 받은 토큰으로 보지 않는다.
const verify = async token => {
  const { result } = await request('common/v1/members/me', {}, token);
  if (!result?.id) throw Object.assign(new Error('두레이가 본인 정보를 알려 주지 않았어요.'), { rejected: true });
};

// 처음 조회에 성공하면 온보딩의 두레이 연결 배지를 기록한다. 기록하지 못해도 조회 결과는 돌려준다.
// vault는 시험에서 보안 저장소를 바꿔 끼울 때만 준다.
export function doorayHandlers({ recordBadge, home, vault }) {
  tokens = doorayTokenStore(home, vault);
  const withBadge = fn => async args => {
    const result = await fn(args);
    const notice = await recordBadge();
    return notice ? { ...result, notice } : result;
  };
  const form = connectPage({
    verify,
    onConnected: async (token, since) => {
      const { persistent } = tokens.save(token, since);
      const badge = await recordBadge();
      return [persistent ? '' : MEMORY_ONLY_NOTICE, badge].filter(Boolean).join(' ');
    },
    ttlMs: CONNECT_TTL_MS,
    note: tokens.note(),
  });

  async function connect() {
    let token, rejected = false;
    try { token = tokens.current(); } catch (e) {
      // 안전하지 않은 파일은 저장 토큰을 못 쓴 것으로, 보안 저장소 오류는 연결이 없는 것으로 보고 새 링크를 준다.
      if (e.unsafe) rejected = true;
      else if (!e.vault) throw e;
      token = '';
    }
    // 형식이 틀린 설정 칸 키는 두레이에 보내지 않았으므로 거절과 따로 안내한다(#979 리뷰 1).
    const badFormat = Boolean(token) && !validTokenFormat(token);
    if (badFormat) { token = ''; rejected = true; }
    if (token) {
      try {
        await verify(token);
        form.close();
        const badge = await recordBadge();
        // 예전 평문 토큰을 옮길 때 보안 저장소를 못 써 메모리에 뒀으면 알린다.
        const notice = [tokens.memoryOnly() && !tokens.configured() ? MEMORY_ONLY_NOTICE : '', badge].filter(Boolean).join(' ');
        return { connected: true, message: '두레이가 연결돼 있어요. "오늘 일정 알려줘"라고 말해 보세요.', ...(notice && { notice }) };
      } catch (e) {
        if (!e.rejected) throw e;
        rejected = true;
      }
    }
    // 설정 값이 먼저 쓰이므로 새로 받아도 소용없다. 설정을 고치거나 비우게 한다.
    if (rejected && tokens.configured()) {
      if (badFormat) return { connected: false, message: CONFIGURED_BAD_FORMAT };
      return { connected: false, message: '플러그인 설정의 "두레이 연결 키"를 두레이가 받지 않았어요. Claude의 플러그인 설정에서 애딘 키트의 두레이 연결 키를 새 키로 바꾸거나 비운 뒤 다시 "두레이 연결해줘"라고 말해 주세요.' };
    }
    const url = await form.open(tokens.disconnectedAt());
    return {
      connected: false,
      url,
      message: `${rejected ? '저장한 연결 키를 두레이가 받지 않았어요. ' : ''}링크를 브라우저에서 열고 두레이 연결 키를 붙여 넣어 주세요. 연결 키는 두레이 웹에서 설정 > 보안 > 개인 액세스 토큰(API)으로 가서 토큰 발급을 누르면 나오는 글자예요. ${tokens.note()} 대화와 애딘 키트로는 보내지 않아요. 연결 키를 대화에 붙여 넣지 마세요. 링크는 이 PC에서만 열리고 ${Math.round(CONNECT_TTL_MS / 60_000)}분 동안 쓸 수 있어요. 연결하면 Claude에 알려 주세요.`,
    };
  }

  function disconnect() {
    form.close();
    const removed = tokens.remove();
    const configuredNote = tokens.configured() ? ' 플러그인 설정의 "두레이 연결 키"는 Claude의 플러그인 설정에서 직접 지워 주세요.' : '';
    return { message: `${removed ? '이 PC에 저장한 두레이 연결 키를 지웠어요.' : '이 PC에 저장한 두레이 연결 키가 없어요.'}${configuredNote}` };
  }

  return { dooray_schedule: withBadge(schedule), dooray_tasks: withBadge(tasks), dooray_task: withBadge(task), dooray_connect: connect, dooray_disconnect: disconnect };
}
