import { spawn } from 'node:child_process';

// Process-wide promise-chain locks keyed by namespace (e.g. `control:<repo>` or `builder:<repo>`).
const repoLocks = new Map<string, Promise<void>>();

export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate, () => gate);
  repoLocks.set(key, tail);

  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === tail) {
      repoLocks.delete(key);
    }
  }
}

export function scrubTokens(text: string, tokens: readonly (string | undefined)[]): string {
  let out = text;
  for (const t of tokens) {
    if (!t) continue;
    out = out.replaceAll(t, '[REDACTED]');
    out = out.replaceAll(
      Buffer.from(`x-access-token:${t}`, 'utf8').toString('base64'),
      '[REDACTED]',
    );
  }
  return out;
}

export interface HardenedGitOptions {
  args: string[];
  cwd?: string;
  token?: string;
  extraEnv?: Record<string, string>;
  stdinText?: string;
  stdinFd?: number;
  stdoutFd?: number;
  timeoutMs?: number;
  allowFileProtocol?: boolean;
  signal?: AbortSignal;
  asBuffer?: boolean;
}

export interface HardenedGitResult {
  code: number;
  stdout: string;
  stderr: string;
  stdoutBuffer?: Buffer;
}

/**
 * Runs `git` with hardened isolation flags (`core.hooksPath=/dev/null`, `core.fsmonitor=false`,
 * `fsckObjects=true`, empty global/system config), a strict env allowlist (no `process.env`
 * spread), and token injection solely via `GIT_CONFIG_COUNT`/`KEY_0`/`VALUE_0` environment
 * variables (never in `argv` / `/proc/cmdline` or `execFile` error messages).
 */
export async function runHardenedGit(params: HardenedGitOptions): Promise<HardenedGitResult> {
  if (params.signal?.aborted) {
    throw new Error(`git ${params.args[0] ?? ''} cancelled`);
  }

  const args = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'credential.helper=',
    '-c',
    params.allowFileProtocol ? 'protocol.file.allow=always' : 'protocol.file.allow=never',
    '-c',
    'transfer.fsckObjects=true',
    '-c',
    'fetch.fsckObjects=true',
    '-c',
    'receive.fsckObjects=true',
    ...params.args,
  ];

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'false',
    LANG: 'C.UTF-8',
    ...(params.extraEnv ?? {}),
  };

  if (params.token) {
    const basic = Buffer.from(`x-access-token:${params.token}`, 'utf8').toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }

  const timeoutMs = params.timeoutMs ?? 120_000;
  const secrets = params.token ? [params.token] : [];

  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: params.cwd,
      env,
      stdio: [params.stdinFd ?? 'pipe', params.stdoutFd ?? 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    let killEscalationTimer: NodeJS.Timeout | undefined;

    const terminateChild = () => {
      if (!child.killed) {
        child.kill('SIGTERM');
        killEscalationTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
        }, 2000);
        killEscalationTimer.unref?.();
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      params.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      terminateChild();
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`git ${params.args[0] ?? ''} cancelled`));
      }
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      terminateChild();
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`git ${params.args[0] ?? ''} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr!.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(scrubTokens(err.message, secrets)));
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        const stdoutBuffer = Buffer.concat(outChunks);
        resolve({
          code: code ?? 1,
          stdout: scrubTokens(stdoutBuffer.toString('utf8'), secrets),
          stderr: scrubTokens(Buffer.concat(errChunks).toString('utf8'), secrets),
          ...(params.asBuffer ? { stdoutBuffer } : {}),
        });
      }
    });
    child.stdin?.end(params.stdinText);
  });
}

export async function runHardenedGitChecked(params: HardenedGitOptions): Promise<HardenedGitResult> {
  const res = await runHardenedGit(params);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`;
    throw new Error(`git ${params.args[0] ?? ''} failed: ${detail}`);
  }
  return res;
}
