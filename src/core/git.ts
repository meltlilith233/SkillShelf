import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors';
import { validateRefName } from './github';

export interface GitClientOptions {
  gitPath?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface GitTreeEntry {
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size: number | null;
  path: string;
}

interface RunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string | undefined>;
}

interface RawResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number | null;
}

const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT = 64 * 1024 * 1024;

function sanitizeGitOutput(input: string): string {
  return input
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim();
}

function summarizeStderr(stderr: string): string {
  const lines = sanitizeGitOutput(stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const relevant = lines.filter((line) => !line.startsWith('warning:'));
  const chosen = relevant.length > 0 ? relevant : lines;
  const summary = chosen.slice(-3).join(' · ');
  return summary.length > 420 ? `${summary.slice(0, 417)}...` : summary;
}

function classifyGitFailure(stderr: string, context: string): AppError {
  const lower = stderr.toLowerCase();
  const summary = summarizeStderr(stderr);

  if (
    /repository not found|not found|does not appear to be a git repository/i.test(lower) &&
    !/could not resolve host|unable to access/.test(lower)
  ) {
    return new AppError(
      'GIT_AUTH',
      '仓库不存在，或当前本机 Git 凭据无权访问它。私有仓库请确认本机凭据或 SSH key 可用。',
      { git: summary },
    );
  }
  if (
    /authentication failed|could not read username|terminal prompts disabled|permission denied \(publickey|host key verification failed|invalid username or password|http basic: access denied|not authorized|requested url returned error: (?:401|403|404)/i.test(
      lower,
    )
  ) {
    return new AppError(
      'GIT_AUTH',
      '无法访问仓库。若为私有仓库，请确认本机 Git 凭据或 SSH key 可用；SkillShelf 不会在应用内保存令牌。',
      { git: summary },
    );
  }
  if (
    /could not resolve host|failed to connect|connection timed out|connection refused|connection reset|unable to access|requested url returned error: 5\d\d|ssl|tls|certificate|rpc failed|early eof|recv failure|network is unreachable|operation timed out|temporary failure in name resolution/i.test(
      lower,
    )
  ) {
    return new AppError(
      'GIT_NETWORK',
      '无法连接 GitHub。请检查网络、代理或防火墙设置后重试。',
      { git: summary },
    );
  }
  return new AppError(
    'GIT_FAILED',
    `Git ${context}失败${summary ? `：${summary}` : '。'}`,
    { git: summary },
  );
}

export class GitClient {
  private readonly gitPath: string;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly timeoutMs: number;

  constructor(options: GitClientOptions = {}) {
    this.gitPath = options.gitPath ?? 'git';
    this.baseEnv = { ...options.env };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private runRaw(args: string[], options: RunOptions = {}): Promise<RawResult> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    return new Promise((resolve, reject) => {
      let settled = false;
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.gitPath, args, {
          env: {
            ...process.env,
            ...this.baseEnv,
            ...options.env,
            GIT_TERMINAL_PROMPT: '0',
            LC_ALL: 'C',
            LANG: 'C',
          },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        reject(
          err.code === 'ENOENT'
            ? new AppError('GIT_NOT_FOUND', '未找到 Git。请确认已安装 Git 并加入 PATH 后重试。')
            : new AppError('GIT_FAILED', '无法启动 Git 进程。', { cause: err.message }),
        );
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let timedOut = false;
      let overflowed = false;

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          overflowed = true;
          child.kill();
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrChunks.reduce((sum, item) => sum + item.length, 0) < 256 * 1024) {
          stderrChunks.push(chunk);
        }
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        finish(() => {
          if (error.code === 'ENOENT') {
            reject(new AppError('GIT_NOT_FOUND', '未找到 Git。请确认已安装 Git 并加入 PATH 后重试。'));
          } else {
            reject(new AppError('GIT_FAILED', `无法启动 Git 进程：${error.message}`));
          }
        });
      });
      child.on('close', (code) => {
        finish(() => {
          const stderr = Buffer.concat(stderrChunks).toString('utf8');
          if (timedOut) {
            reject(new AppError('GIT_NETWORK', 'Git 操作超时。请检查网络后重试。'));
            return;
          }
          if (overflowed) {
            reject(new AppError('GIT_FAILED', 'Git 输出过大，已中止操作。'));
            return;
          }
          resolve({
            stdout: Buffer.concat(stdoutChunks),
            stderr,
            exitCode: code,
          });
        });
      });
    });
  }

  private async run(args: string[], context: string, options: RunOptions = {}): Promise<Buffer> {
    const result = await this.runRaw(args, options);
    if (result.exitCode !== 0) {
      throw classifyGitFailure(result.stderr, context);
    }
    return result.stdout;
  }

  async ensureMirror(repoUrl: string, mirrorDir: string): Promise<void> {
    const headPath = path.join(mirrorDir, 'HEAD');
    const configPath = path.join(mirrorDir, 'config');
    const existing = await Promise.all([
      fs.stat(headPath).then((stat) => stat.isFile()).catch(() => false),
      fs.stat(configPath).then((stat) => stat.isFile()).catch(() => false),
    ]);
    if (existing[0] && existing[1]) {
      await this.run(
        ['-C', mirrorDir, 'fetch', '--prune', '--tags', '--quiet', 'origin'],
        '获取远端更新',
        { timeoutMs: 120_000 },
      );
      return;
    }
    await fs.mkdir(path.dirname(mirrorDir), { recursive: true });
    try {
      await this.run(
        ['clone', '--mirror', '--quiet', '--', repoUrl, mirrorDir],
        '克隆仓库',
        { timeoutMs: 180_000 },
      );
    } catch (error) {
      await fs.rm(mirrorDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async listRefs(mirrorDir: string): Promise<string[]> {
    const output = await this.run(
      ['-C', mirrorDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/tags'],
      '读取分支',
    );
    const refs = output
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return [...new Set(refs)];
  }

  async headRef(mirrorDir: string): Promise<string | null> {
    const result = await this.runRaw(['-C', mirrorDir, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (result.exitCode !== 0) return null;
    const ref = result.stdout.toString('utf8').trim();
    return ref || null;
  }

  async resolveCommit(mirrorDir: string, ref: string | null): Promise<string> {
    const candidates =
      ref === null
        ? ['HEAD']
        : (() => {
            const safeRef = validateRefName(ref);
            return [`refs/heads/${safeRef}`, `refs/tags/${safeRef}`, safeRef];
          })();
    for (const candidate of candidates) {
      const result = await this.runRaw(
        ['-C', mirrorDir, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
      );
      if (result.exitCode === 0) {
        const sha = result.stdout.toString('utf8').trim();
        if (SHA_PATTERN.test(sha)) return sha;
      }
    }
    if (ref === null) {
      throw new AppError('GIT_INVALID_REF', '仓库的默认分支不可用（仓库可能为空或缺少 HEAD）。');
    }
    throw new AppError('GIT_INVALID_REF', `在仓库中找不到分支、标签或提交“${ref}”。`);
  }

  async listTree(mirrorDir: string, commit: string): Promise<GitTreeEntry[]> {
    if (!SHA_PATTERN.test(commit)) throw new AppError('VALIDATION', '提交标识不合法。');
    const output = await this.run(
      ['-C', mirrorDir, 'ls-tree', '-r', '-l', '-z', '--full-tree', commit],
      '读取仓库文件树',
    );
    const entries: GitTreeEntry[] = [];
    const chunks = output.toString('utf8').split('\0');
    for (const chunk of chunks) {
      if (!chunk) continue;
      const tab = chunk.indexOf('\t');
      if (tab === -1) continue;
      const meta = chunk.slice(0, tab).trim().split(/\s+/);
      const mode = meta[0] ?? '';
      const type = meta[1];
      const sha = meta[2] ?? '';
      const sizeRaw = meta[3] ?? '-';
      const filePath = chunk.slice(tab + 1);
      if (type !== 'blob' && type !== 'tree' && type !== 'commit') continue;
      if (!SHA_PATTERN.test(sha)) continue;
      entries.push({
        mode,
        type,
        sha,
        size: sizeRaw === '-' ? null : Number.parseInt(sizeRaw, 10),
        path: filePath,
      });
    }
    return entries;
  }

  async readBlob(mirrorDir: string, sha: string, maxBytes?: number): Promise<Buffer> {
    if (!SHA_PATTERN.test(sha)) throw new AppError('VALIDATION', 'Git 对象标识不合法。');
    const output = await this.run(
      ['-C', mirrorDir, 'cat-file', 'blob', sha],
      '读取技能文件',
      maxBytes ? { maxOutputBytes: maxBytes } : undefined,
    );
    return output;
  }
}

export { classifyGitFailure, summarizeStderr };
