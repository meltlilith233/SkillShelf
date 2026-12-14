import { AppError } from './errors';
import { validateRepoRelativePath } from './paths';

export interface ParsedGithubReference {
  owner: string;
  repo: string;
  /** `owner/repo` */
  label: string;
  /** HTTPS clone URL without credentials. */
  canonicalUrl: string;
  /** Raw path segments after `/tree/`, when the input is a tree URL. */
  treeSegments: string[] | null;
}

export interface LocatorOptions {
  ref?: string;
  subPath?: string;
}

export interface ResolvedLocator {
  /** Requested ref; null means "follow the repository's default branch". */
  ref: string | null;
  /** Concrete branch/tag name (or `HEAD` for an unresolved detached default). */
  resolvedRef: string;
  refLabel: string;
  subPath: string | null;
}

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

function normalizeRepoName(raw: string): string {
  const value = raw.replace(/\.git$/i, '');
  if (!value || value === '.' || value === '..' || !REPO_PATTERN.test(value)) {
    throw new AppError('VALIDATION', 'GitHub 仓库名不合法。');
  }
  return value;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new AppError('VALIDATION', '链接中包含无法解码的字符。');
  }
}

function splitPathname(pathname: string): string[] {
  return pathname
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(decodeSegment);
}

/**
 * Parse a GitHub reference. Accepted forms:
 *   owner/repo
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo/tree/<ref>[/<subpath...>]
 *   git@github.com:owner/repo.git
 *   ssh://git@github.com/owner/repo.git
 *   github.com/owner/repo
 */
export function parseGithubReference(input: string): ParsedGithubReference {
  const raw = input.trim();
  if (!raw) throw new AppError('VALIDATION', '请输入 GitHub 仓库地址或 owner/repo。');
  if (raw.length > 600) throw new AppError('VALIDATION', '仓库引用过长。');
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new AppError('VALIDATION', '仓库引用包含非法控制字符。');

  let segments: string[];
  const sshMatch = raw.match(/^git@github\.com:(.+)$/i) ?? raw.match(/^ssh:\/\/git@github\.com\/(.+)$/i);
  if (sshMatch?.[1]) {
    segments = splitPathname(sshMatch[1]);
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new AppError('VALIDATION', '无法解析该链接，请检查 GitHub 地址是否正确。');
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      throw new AppError('VALIDATION', '目前只支持 GitHub 仓库（github.com）。');
    }
    if (url.username || url.password) {
      throw new AppError('VALIDATION', '请勿在链接中包含用户名或令牌；私有仓库请使用本机 Git 凭据。');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new AppError('VALIDATION', '只支持 HTTPS 或 SSH 形式的 GitHub 仓库地址。');
    }
    segments = splitPathname(url.pathname);
  } else if (/^(?:www\.)?github\.com\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(`https://${raw}`);
    } catch {
      throw new AppError('VALIDATION', '无法解析该链接，请检查 GitHub 地址是否正确。');
    }
    segments = splitPathname(url.pathname);
  } else if (raw.includes('://') || raw.includes('@')) {
    throw new AppError('VALIDATION', '只支持 github.com 的仓库地址，或 owner/repo 简写。');
  } else {
    segments = splitPathname(raw);
    if (segments.length !== 2) {
      throw new AppError(
        'VALIDATION',
        '简写格式应为 owner/repo；如需指定分支或子目录，请使用完整的 GitHub /tree/ 链接，或展开“分支与子目录”手动填写。',
      );
    }
  }

  if (segments.length < 2) {
    throw new AppError('VALIDATION', 'GitHub 地址需要包含 owner 与 repo，例如 owner/repo。');
  }
  const owner = segments[0] ?? '';
  const repo = normalizeRepoName(segments[1] ?? '');
  if (!OWNER_PATTERN.test(owner)) {
    throw new AppError('VALIDATION', `GitHub 所有者“${owner}”不合法。`);
  }

  const rest = segments.slice(2);
  let treeSegments: string[] | null = null;
  if (rest.length > 0) {
    if (rest[0] === 'tree') {
      const tree = rest.slice(1);
      if (tree.length === 0) {
        throw new AppError('VALIDATION', '/tree/ 链接需要包含分支或标签名。');
      }
      for (const segment of tree) {
        if (!segment || segment === '.' || segment === '..' || segment.includes('\\') || /[\u0000-\u001f]/.test(segment)) {
          throw new AppError('VALIDATION', '链接包含不安全的路径片段。');
        }
      }
      treeSegments = tree;
    } else if (rest[0] === 'blob') {
      throw new AppError('VALIDATION', '不支持文件（/blob/）链接；请使用仓库地址或 /tree/ 目录链接。');
    } else {
      throw new AppError(
        'VALIDATION',
        '只支持仓库地址、owner/repo，或 /tree/<ref>/<subpath> 形式的目录链接。',
      );
    }
  }

  return {
    owner,
    repo,
    label: `${owner}/${repo}`,
    canonicalUrl: `https://github.com/${owner}/${repo}.git`,
    treeSegments,
  };
}

export function validateRefName(input: string): string {
  const ref = input.trim();
  if (!ref) throw new AppError('VALIDATION', '分支或标签名不能为空。');
  if (ref.length > 200) throw new AppError('VALIDATION', '分支或标签名过长。');
  if (
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{') ||
    ref.includes('\\') ||
    /[\s~^:?*[\u0000-\u001f\u007f]/.test(ref)
  ) {
    throw new AppError('VALIDATION', `分支或标签名“${ref}”不合法。`);
  }
  return ref;
}

function startsWithSegments(value: string[], prefix: string[]): boolean {
  if (prefix.length > value.length) return false;
  return prefix.every((segment, index) => value[index] === segment);
}

/**
 * Resolve a reference plus optional explicit overrides into the concrete ref
 * and subpath used for scanning. For tree URLs, the longest remote branch/tag
 * matching the URL segments wins, so branch names containing `/` work.
 */
export function resolveLocator(
  parsed: ParsedGithubReference,
  options: LocatorOptions,
  remoteRefs: string[],
  headRef: string | null,
): ResolvedLocator {
  let explicitRef: string | null = options.ref?.trim() ? validateRefName(options.ref) : null;
  const explicitSubRaw = options.subPath?.trim() ?? '';
  let subPath: string | null = explicitSubRaw
    ? validateRepoRelativePath(explicitSubRaw, { allowRoot: false })
    : null;

  const tree = parsed.treeSegments;
  if (tree) {
    if (explicitRef === null) {
      const sortedRefs = [...new Set(remoteRefs)].sort((a, b) => {
        const depth = b.split('/').length - a.split('/').length;
        return depth !== 0 ? depth : b.length - a.length;
      });
      let matched: { ref: string; rest: string[] } | null = null;
      for (const candidate of sortedRefs) {
        const parts = candidate.split('/');
        if (startsWithSegments(tree, parts)) {
          matched = { ref: candidate, rest: tree.slice(parts.length) };
          break;
        }
      }
      if (matched) {
        explicitRef = validateRefName(matched.ref);
        if (subPath === null && matched.rest.length > 0) {
          subPath = validateRepoRelativePath(matched.rest.join('/'));
        }
      } else {
        explicitRef = validateRefName(tree[0] ?? '');
        if (subPath === null && tree.length > 1) {
          subPath = validateRepoRelativePath(tree.slice(1).join('/'));
        }
      }
    } else if (subPath === null) {
      const refParts = explicitRef.split('/');
      if (startsWithSegments(tree, refParts) && tree.length > refParts.length) {
        subPath = validateRepoRelativePath(tree.slice(refParts.length).join('/'));
      } else if (tree.length > 1) {
        // A standard tree URL is /tree/<its-ref>/<subpath>. If the user
        // overrode the ref, keep that URL's subpath.
        subPath = validateRepoRelativePath(tree.slice(1).join('/'));
      }
    }
  }

  if (explicitRef !== null) explicitRef = validateRefName(explicitRef);
  if (subPath !== null) subPath = validateRepoRelativePath(subPath);

  const resolvedRef = explicitRef ?? headRef ?? 'HEAD';
  return {
    ref: explicitRef,
    resolvedRef,
    refLabel: resolvedRef,
    subPath,
  };
}
