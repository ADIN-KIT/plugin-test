// 두레이 토큰을 운영체제 보안 저장소에 암호화해 저장한다(#962).
// macOS는 키체인, Windows는 DPAPI(현재 사용자), Linux는 secret-tool. 보안 저장소를 쓸 수 없으면 디스크에 쓰지 않고 이 프로세스 메모리에만 둔다.
// 토큰은 명령줄 인자에 두지 않는다(다른 프로그램이 프로세스 목록에서 볼 수 있다). 표준 입력으로만 넘긴다.
// 오류 문장에는 명령의 출력 대신 우리가 정한 문장만 넣는다. 출력에 토큰이 섞여도 대화와 로그에 나오지 않게 하기 위함이다.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const SERVICE = 'adin-kit-dooray';
const LABEL = 'Adin Kit Dooray token';
const MACOS_SECURITY = '/usr/bin/security';
const KEYCHAIN_NOT_FOUND = 44; // security가 항목을 찾지 못했을 때 돌려주는 종료 코드. 검색 자체가 실패해도 같은 값일 수 있다.
const SECRET_TOOL_NOT_FOUND = 1; // secret-tool은 항목이 없을 때와 키링에 닿지 못할 때 모두 1로 끝난다.
const COMMAND_TIMEOUT_MS = 15_000;

export const MEMORY_ONLY_NOTICE = '이 PC의 보안 저장소를 쓸 수 없어 두레이 연결 키를 Claude를 끌 때까지만 기억해요. Claude를 다시 켜면 "두레이 연결해줘"라고 말해 다시 연결해 주세요.';

// vault: 참이면 보안 저장소 명령이 실패한 것. 연결 안내는 이 오류를 새 링크로 다시 연결하게 한다.
const failed = message => Object.assign(new Error(message), { vault: true });
const readFailed = () => failed('두레이 연결 키를 보안 저장소에서 읽지 못했어요. "두레이 연결해줘"라고 말해 다시 연결해 주세요.');
const writeFailed = () => failed('두레이 연결 키를 보안 저장소에 저장하지 못했어요.');
// 지우지 못해도 연결을 끊은 시각보다 먼저 저장한 값은 쓰지 않는다(dooray-connect.mjs).
const deleteFailed = () => failed('두레이 연결 키를 보안 저장소에서 지우지 못했어요. 연결은 끊어 이 키를 더 쓰지 않아요.');

// run(command, args, input) → { status, stdout, error }. 시험에서 바꿔 끼운다.
export function runCommand(command, args, input) {
  const r = spawnSync(command, args, { input, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? '', error: r.error };
}

// 한 PC에서 애딘 키트 폴더(ADIN_HOME)가 여럿이어도 서로의 토큰을 덮어쓰지 않게 폴더마다 다른 계정 이름을 쓴다.
const accountFor = home => createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 16);
const chomp = text => text.replace(/\r?\n$/, '');

function memoryVault() {
  let value = '';
  return { get: () => value, set: v => { value = v; return { persistent: false }; }, delete: () => { value = ''; } };
}

// 값은 "저장 시각:토큰"이다(dooray-connect.mjs). 시각이 없으면 가장 오래된 것으로 본다.
const stampOf = value => Number(/^(\d+):/.exec(value)?.[1] ?? -1);

// 보안 저장소에 쓰지 못하면(키체인 잠김, PowerShell 차단, 키링 없음) 이 프로세스 메모리에 둔다.
// 읽을 때는 둘 중 나중에 저장한 값을 쓴다. 다른 프로세스가 그 뒤 보안 저장소에 새로 연결했으면 그 값이 이긴다.
function withMemoryFallback(store) {
  const memory = memoryVault();
  let fromMemory = false; // 마지막 get()이 메모리 값을 돌려줬는지. 연결 확인에서 "끌 때까지만 기억해요"를 붙일지 정한다.
  return {
    get() {
      const kept = memory.get();
      fromMemory = false;
      if (!kept) return store.get();
      let stored = '';
      // 보안 저장소를 읽지 못하는 동안은 메모리 값을 쓴다. 메모리로 옮긴 이유가 그것이다.
      try { stored = store.get(); } catch (e) { if (!e.vault) throw e; }
      if (stampOf(stored) > stampOf(kept)) return stored;
      fromMemory = true;
      return kept;
    },
    fromMemory: () => fromMemory,
    set(value) {
      try {
        store.set(value);
      } catch (e) {
        if (!e.vault) throw e;
        return memory.set(value);
      }
      memory.delete();
      return { persistent: true };
    },
    delete() { memory.delete(); store.delete(); },
  };
}

// security -i는 표준 입력의 한 줄을 명령으로 읽는다. 값은 16진수(-X)로 넘겨 따옴표·공백 처리를 없앤다.
function keychainStore(home, run, service) {
  const account = accountFor(home);
  const id = ['-s', service, '-a', account];
  const get = () => {
    const r = run(MACOS_SECURITY, ['find-generic-password', ...id, '-w']);
    if (r.status === KEYCHAIN_NOT_FOUND) return '';
    if (r.error || r.status !== 0) throw readFailed();
    return chomp(r.stdout);
  };
  return {
    get,
    set(value) {
      const hex = Buffer.from(value, 'utf8').toString('hex');
      const r = run(MACOS_SECURITY, ['-i'], `add-generic-password -U -s ${service} -a ${account} -l "${LABEL}" -X ${hex}\n`);
      if (r.error || r.status !== 0) throw writeFailed();
      // security -i는 안의 명령이 실패해도 0으로 끝날 수 있어 읽어서 확인한다.
      let stored;
      try { stored = get(); } catch { throw writeFailed(); }
      if (stored !== value) throw writeFailed();
    },
    delete() {
      const r = run(MACOS_SECURITY, ['delete-generic-password', ...id]);
      if (r.status === KEYCHAIN_NOT_FOUND) return;
      if (r.error || r.status !== 0) throw deleteFailed();
    },
  };
}

// DPAPI는 현재 Windows 사용자만 풀 수 있는 암호문을 만든다. 암호문만 파일에 둔다.
const POWERSHELL = 'powershell.exe';
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-Command'];
const PS_SEAL = '$t=[Console]::In.ReadLine(); ConvertTo-SecureString -String $t -AsPlainText -Force | ConvertFrom-SecureString';
const PS_OPEN = '$c=[Console]::In.ReadLine(); [System.Net.NetworkCredential]::new(\'\', (ConvertTo-SecureString -String $c)).Password';
function dpapiStore(home, run) {
  const file = path.join(home, 'dooray-token.dpapi');
  return {
    get() {
      let sealed;
      try { sealed = fs.readFileSync(file, 'utf8').trim(); } catch (e) { if (e.code === 'ENOENT') return ''; throw Object.assign(readFailed(), { cause: e }); }
      if (!sealed) return '';
      const r = run(POWERSHELL, [...PS_ARGS, PS_OPEN], `${sealed}\n`);
      if (r.error || r.status !== 0) throw readFailed();
      return chomp(r.stdout);
    },
    set(value) {
      const r = run(POWERSHELL, [...PS_ARGS, PS_SEAL], `${value}\n`);
      const sealed = r.stdout.trim();
      if (r.error || r.status !== 0 || !/^[0-9a-f]+$/i.test(sealed)) throw writeFailed();
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(tmp, sealed, { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, file);
      } catch (e) {
        throw Object.assign(writeFailed(), { cause: e }); // 디스크가 가득 차도 메모리로 넘어가게 한다.
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },
    delete() {
      try { fs.rmSync(file, { force: true }); } catch (e) { throw Object.assign(deleteFailed(), { cause: e }); }
    },
  };
}

// secret-tool(libsecret)은 비밀을 표준 입력으로 받는다.
function secretToolStore(home, run, command, service) {
  const attrs = ['service', service, 'account', accountFor(home)];
  return {
    get() {
      const r = run(command, ['lookup', ...attrs]);
      if (r.error?.code === 'ENOENT') return '';
      if (r.error) throw readFailed();
      if (r.status === SECRET_TOOL_NOT_FOUND) return '';
      if (r.status !== 0) throw readFailed();
      return chomp(r.stdout);
    },
    set(value) {
      const r = run(command, ['store', `--label=${LABEL}`, ...attrs], value);
      if (r.error || r.status !== 0) throw writeFailed();
    },
    delete() {
      const r = run(command, ['clear', ...attrs]);
      if (r.error?.code === 'ENOENT') return;
      if (r.error || (r.status !== 0 && r.status !== SECRET_TOOL_NOT_FOUND)) throw deleteFailed();
    },
  };
}

// ADIN_SECRET_TOOL: secret-tool과 같은 사용법의 명령 경로. 지정하면 운영체제와 상관없이 그 명령을 쓴다(Linux에서 다른 경로에 둔 경우, 시험).
// service는 시험에서 실제 항목과 겹치지 않게 바꿀 때만 준다.
// set은 { persistent }를 돌려준다. 거짓이면 보안 저장소를 쓰지 못해 메모리에만 뒀다.
export function systemVault(home, { platform = process.platform, run = runCommand, env = process.env, service = SERVICE } = {}) {
  if (env.ADIN_SECRET_TOOL) return withMemoryFallback(secretToolStore(home, run, env.ADIN_SECRET_TOOL, service));
  if (platform === 'darwin') return withMemoryFallback(keychainStore(home, run, service));
  if (platform === 'win32') return withMemoryFallback(dpapiStore(home, run));
  return withMemoryFallback(secretToolStore(home, run, 'secret-tool', service));
}

// 입력 페이지에 적는 저장 방식. 보안 저장소가 없을 수 있는 Linux는 그 경우까지 적는다.
export function storageNote(platform = process.platform, env = process.env) {
  if (!env.ADIN_SECRET_TOOL && (platform === 'darwin' || platform === 'win32')) return '연결 키는 암호화해서 이 PC에만 저장해요.';
  return '연결 키는 이 PC의 보안 저장소에 암호화해서 저장해요. 보안 저장소가 없으면 Claude를 끌 때까지만 기억해요.';
}
