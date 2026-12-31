// 두레이 개인 토큰을 대화(모델)를 거치지 않고 받아 이 PC에만 저장한다(#951).
// 입력은 127.0.0.1에서만 열리는 한 번 쓰는 페이지로 받는다. 토큰은 애딘 키트 서버로 보내지 않는다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_BODY_BYTES = 4096; // 두레이 토큰은 수십 자다. 그보다 큰 본문은 읽지 않고 거절한다.
const SECRET_BYTES = 32;
// 공백·줄바꿈·비ASCII가 섞이면 HTTP 헤더를 만들 때 fetch 오류 문장에 값 전체가 실린다. 두레이에 보내기 전에 막는다.
export const validTokenFormat = token => /^[\x21-\x7e]{1,512}$/.test(token);

// 토큰 우선순위: 플러그인 설정 값 → 저장한 값. 설정 값이 ${user_config...}처럼 치환되지 않았으면 없는 것으로 본다.
// 연결 끊기는 파일을 지우지 않고 끊은 시각을 남긴다. 다른 MCP 프로세스에서 확인 중이던 토큰이 끊은 뒤에 저장되지 않게 하기 위함이다.
export function doorayTokenStore(home) {
  const file = path.join(home, 'dooray.json');
  const isMine = st => typeof process.getuid !== 'function' || st.uid === process.getuid();
  // Windows의 Node는 파일 권한 비트를 0o666처럼 돌려주고 chmod로 좁힐 수도 없어, 권한 비트 검사는 Windows가 아닐 때만 한다.
  const loose = (st, bits) => process.platform !== 'win32' && (st.mode & bits) !== 0;
  const unsafe = () => Object.assign(new Error('저장한 두레이 토큰 파일을 다른 사람도 바꿀 수 있는 상태라 쓰지 않았어요. "두레이 연결해줘"라고 말해 다시 연결해 주세요.'), { unsafe: true });
  const configured = () => {
    const value = process.env.DOORAY_TOKEN;
    return !value || value.startsWith('${') ? '' : value.trim();
  };
  // 심볼릭 링크는 따라가지 않고(O_NOFOLLOW), 나만 읽고 쓸 수 있는 파일과 폴더일 때만 읽는다.
  const read = () => {
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch (e) { if (e.code === 'ENOENT') return {}; if (e.code === 'ELOOP') throw unsafe(); throw e; }
    try {
      const st = fs.fstatSync(fd), dir = fs.lstatSync(home);
      if (!st.isFile() || !isMine(st) || loose(st, 0o077) || !dir.isDirectory() || !isMine(dir) || loose(dir, 0o022)) throw unsafe();
      try { return JSON.parse(fs.readFileSync(fd, 'utf8')) ?? {}; } catch (e) { if (e instanceof SyntaxError) return {}; throw e; }
    } finally { fs.closeSync(fd); }
  };
  const saved = () => String(read().token ?? '').trim();
  // 폴더가 다른 사람도 쓸 수 있게 열려 있으면 파일을 바꿔치기할 수 있어 나만 쓰게 좁힌다. 남의 폴더면 쓰지 않는다.
  const ownHome = () => {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(home);
    if (!st.isDirectory() || !isMine(st)) throw new Error('애딘 키트 폴더가 내 폴더가 아니라 두레이 토큰을 저장하지 않았어요.');
    if (loose(st, 0o077)) fs.chmodSync(home, 0o700);
  };
  // 다른 MCP 프로세스가 쓰는 도중의 파일을 읽지 않도록 임시 파일에 다 쓴 뒤 이름을 바꾼다.
  // 임시 파일은 새로 만들 때만 연다(wx). 미리 있던 파일이나 심볼릭 링크를 따라 쓰지 않는다.
  const write = data => {
    ownHome();
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };
  // since: 입력 페이지를 연 시각. 그 뒤에 어느 프로세스에서든 연결을 끊었으면 저장하지 않는다.
  const save = (token, since) => {
    let state = {};
    try { state = read(); } catch (e) { if (!e.unsafe) throw e; } // 안전하지 않은 파일은 새 파일로 바꾼다.
    if (Number(state.disconnectedAt) >= since) throw Object.assign(new Error('연결을 끊어 저장하지 않았어요.'), { disconnected: true });
    // 끊은 시각을 남겨 둔다. 지우면 끊기 전에 연 다른 프로세스의 페이지가 새로 연결한 토큰을 덮어쓸 수 있다.
    write({ token, ...(state.disconnectedAt && { disconnectedAt: state.disconnectedAt }) });
  };
  const remove = () => {
    let had = false;
    try { had = Boolean(saved()); } catch (e) { if (!e.unsafe) throw e; had = true; }
    try {
      write({ disconnectedAt: Date.now() });
    } catch (e) {
      // 폴더가 링크이거나 디스크가 가득 차 새 파일을 못 써도 토큰은 남기지 않는다. 지우지도 못하면 원래 오류를 올린다.
      // 한계: 이때는 끊은 시각도 남지 않아, 다른 프로세스에서 끊기 전에 연 페이지로 다시 제출하면 토큰이 다시 저장될 수 있다.
      try { fs.rmSync(file, { force: true }); } catch { throw e; }
    }
    return had;
  };
  const disconnectedAt = () => {
    try { return Number(read().disconnectedAt) || 0; } catch (e) { if (e.unsafe) return 0; throw e; }
  };
  return { configured, saved, current: () => configured() || saved(), save, remove, disconnectedAt };
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const STYLE = 'body{font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.25rem;line-height:1.6;color:#111}'
  + 'h1{font-size:1.4rem}input{width:100%;box-sizing:border-box;padding:.7rem;font-size:1rem;border:1px solid #bbb;border-radius:.5rem}'
  + 'button{margin-top:1rem;width:100%;padding:.75rem;font-size:1rem;border:0;border-radius:.5rem;background:#111;color:#fff;cursor:pointer}'
  + '.error{color:#b42318;font-weight:600}.muted{color:#555;font-size:.92rem}';
const pageHtml = (title, body) => `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
const formHtml = error => pageHtml('애딘 키트 두레이 연결', `<h1>두레이 연결</h1>
<p>두레이 개인 토큰을 붙여 넣어 주세요. 토큰은 두레이 웹의 설정 &gt; 보안 &gt; 개인 액세스 토큰(API) &gt; 토큰 발급에서 만들어요.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post"><label for="token">두레이 개인 토큰</label>
<input id="token" name="token" type="password" autocomplete="off" required autofocus>
<button type="submit">연결하기</button></form>
<p class="muted">토큰은 이 PC에만 저장돼요. Claude와의 대화와 애딘 키트 서버로는 보내지 않아요.</p>`);
const expiredHtml = pageHtml('링크가 만료됐어요', '<h1>링크가 만료됐어요</h1><p>Claude에게 다시 "두레이 연결해줘"라고 말해 새 링크를 받아 주세요.</p>');
const doneHtml = notice => pageHtml('두레이를 연결했어요', `<h1>연결됐어요</h1>
<p>Claude로 돌아가 "오늘 일정 알려줘"라고 말해 보세요. 이 창은 닫아도 돼요.</p>
${notice ? `<p class="muted">${escapeHtml(notice)}</p>` : ''}`);

// 입력 페이지. 동시에 하나만 열고, 저장하거나 ttlMs가 지나면 닫는다.
// verify(token)는 두레이가 토큰을 받으면 끝나고, 받지 않으면 rejected가 참인 오류를 던진다.
export function connectPage({ verify, onConnected, ttlMs }) {
  let current = null, opening = null;
  // 만료 타이머는 자기 페이지만 닫는다. 그 사이 새로 연 페이지를 닫지 않게 한다.
  // 새 연결을 받지 않게만 하고, 지금 보내는 응답은 끝까지 보낸다.
  const detach = session => {
    if (!session || session.closed) return;
    session.closed = true;
    if (current === session) current = null;
    clearTimeout(session.timer);
    session.server.close();
  };
  const closeSession = session => {
    if (!session) return;
    detach(session);
    session.server.closeAllConnections();
  };
  const close = () => closeSession(current);

  async function handle(req, res, session) {
    const { secret, origin } = session;
    const send = (status, html) => {
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // no-referrer면 브라우저가 폼 제출에 Origin: null을 보내 아래의 같은 Origin 검사에 막힌다.
        'referrer-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        // 스크립트는 쓰지 않는다. 다른 사이트가 이 페이지를 틀에 넣거나 폼을 다른 곳으로 보내지 못하게 한다.
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(html);
    };
    const plain = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(text); };
    // DNS 리바인딩으로 다른 이름이 이 포트를 가리켜도 응답하지 않는다.
    if (req.headers.host !== origin.slice('http://'.length)) return plain(403, '허용하지 않은 주소예요.');
    if (req.url !== `/${secret}`) return plain(404, '없는 페이지예요.');
    if (req.method === 'GET') return send(200, formHtml());
    if (req.method !== 'POST') { res.setHeader('allow', 'GET, POST'); return plain(405, '허용하지 않은 요청이에요.'); }
    // 브라우저는 폼을 보낼 때 Origin을 붙인다. 다른 사이트에서 보낸 폼과 Origin 없는 요청은 받지 않는다.
    if (req.headers.origin !== origin) return plain(403, '허용하지 않은 요청이에요.');
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return plain(413, '내용이 너무 커요.');
    let body = '', size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return plain(413, '내용이 너무 커요.');
      body += chunk;
    }
    const token = (new URLSearchParams(body).get('token') ?? '').trim();
    if (!token) return send(400, formHtml('토큰을 입력해 주세요.'));
    if (!validTokenFormat(token)) return send(400, formHtml('토큰 형식이 맞지 않아요. 두레이에서 복사한 토큰만 붙여 넣어 주세요.'));
    // 확인하는 동안 들어온 제출은 받지 않는다. 둘 다 통과하면 나중 것이 먼저 것을 덮어쓴다.
    if (session.busy) return send(409, formHtml('앞에서 넣은 토큰을 확인하고 있어요. 잠시 뒤 이 페이지를 새로 고쳐 주세요.'));
    session.busy = true;
    try {
      await verify(token);
    } catch (e) {
      // 오류 문장에 토큰이 들어가지 않도록 우리가 정한 문장만 보여 준다.
      return send(400, formHtml(e.rejected ? '두레이가 이 토큰을 받지 않았어요. 토큰을 다시 확인해 주세요.' : '두레이에 연결하지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.'));
    } finally {
      session.busy = false;
    }
    // 확인하는 사이 링크가 만료됐거나 연결 끊기로 닫혔으면 저장하지 않는다.
    if (session.closed) return send(410, expiredHtml);
    detach(session);
    let notice;
    try {
      notice = await onConnected(token, session.startedAt);
    } catch (e) {
      if (e.disconnected) return send(410, expiredHtml);
      throw e;
    }
    res.on('finish', () => session.server.closeAllConnections());
    send(200, doneHtml(notice));
  }

  return {
    close,
    // notBefore: 다른 프로세스에서 연결을 끊은 시각. 그보다 먼저 연 링크는 제출해도 저장되지 않으므로 닫고 새로 연다.
    async open(notBefore = 0) {
      if (current && current.startedAt <= notBefore) closeSession(current);
      if (current) return current.url;
      // 여는 도중에 다시 불러도 같은 링크를 준다.
      opening ??= start().finally(() => { opening = null; });
      return opening;
    },
  };

  async function start() {
      const secret = randomBytes(SECRET_BYTES).toString('hex');
      const server = http.createServer();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const origin = `http://127.0.0.1:${server.address().port}`;
      const session = { server, secret, origin, url: `${origin}/${secret}`, startedAt: Date.now(), busy: false, closed: false, timer: null };
      server.on('request', (req, res) => handle(req, res, session).catch(e => {
        // 저장 실패 같은 예상하지 못한 오류. 브라우저에는 다시 시도하라고 알리고, 원인은 MCP 로그에 남긴다(토큰은 오류 문장에 들어가지 않는다).
        process.stderr.write(`두레이 연결 페이지 오류: ${e.message}\n`);
        if (!res.headersSent) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); res.end('처리하지 못했어요. 다시 시도해 주세요.'); }
      }));
      // MCP 프로세스가 끝날 때 이 페이지 때문에 기다리지 않는다.
      server.unref();
      session.timer = setTimeout(() => closeSession(session), ttlMs);
      session.timer.unref();
      current = session;
      return session.url;
  }
}
