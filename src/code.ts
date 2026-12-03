/**
 * The code a container serves: the git state of the folders it bind-mounts, read when it is
 * shown, never stored — a `git checkout` after `up` shows at once. octopod never fetches:
 * "behind" is as of the last fetch.
 */
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

export interface CodeState {
  /** The work tree's top folder: the clone or the worktree. */
  path: string;
  /** Its `origin` remote, short: `admi-legacy`. */
  repo?: string;
  /** Absent when HEAD is detached. */
  branch?: string;
  /** The short commit. */
  commit: string;
  /** Uncommitted changes to tracked files. */
  dirty: boolean;
  /** Its upstream, and how far ahead and behind it is. */
  upstream?: string;
  ahead?: number;
  behind?: number;
}

/** A remote's URL as a short name: `git@host:org/admi-legacy.git` → `admi-legacy`. */
export function repoName(url: string): string | undefined {
  const name = basename(url.trim().replace(/\/+$/, '').replace(/^.*:/, '')).replace(/\.git$/, '');
  return name || undefined;
}

/** `git status --porcelain=v2 --branch --untracked-files=no`, read. */
export function parseStatus(path: string, output: string, origin?: string): CodeState | undefined {
  let commit = '';
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  let dirty = false;
  for (const line of output.split('\n')) {
    if (line.startsWith('# branch.oid ')) commit = line.slice(13).trim();
    else if (line.startsWith('# branch.head ')) {
      const head = line.slice(14).trim();
      branch = head === '(detached)' ? undefined : head;
    } else if (line.startsWith('# branch.upstream ')) upstream = line.slice(18).trim();
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) [ahead, behind] = [Number(m[1]), Number(m[2])];
    } else if (line.trim() && !line.startsWith('#')) dirty = true;
  }
  // A repository with no commit yet says `(initial)`: nothing to show.
  if (!/^[0-9a-f]{7,}$/.test(commit)) return undefined;
  const repo = origin ? repoName(origin) : undefined;
  return {
    path,
    ...(repo ? { repo } : {}),
    ...(branch ? { branch } : {}),
    commit: commit.slice(0, 9),
    dirty,
    ...(upstream ? { upstream } : {}),
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
  };
}

/** What is wrong with the code, for a warning: changes not committed, behind, another branch. */
export function codeWarnings(code: CodeState, expected?: string): string[] {
  const where = code.repo ?? basename(code.path);
  const out: string[] = [];
  if (expected && code.branch !== expected) out.push(`${where} is on ${code.branch ?? 'a detached HEAD'}, not ${expected} (${code.path})`);
  if (code.behind) out.push(`${where} is ${code.behind} commit${code.behind > 1 ? 's' : ''} behind ${code.upstream} (${code.path})`);
  if (code.dirty) out.push(`${where} has uncommitted changes (${code.path})`);
  return out;
}

type Git = (args: string[]) => Promise<string | undefined>;

const execGit: Git = (args) =>
  promisify(execFile)('git', args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }).then(
    (r) => r.stdout,
    () => undefined,
  );

/**
 * Reads the git state of folders, each work tree once. A short memory: the console asks every
 * few seconds, and `git status` walks the whole tree.
 */
export class CodeReader {
  private tops = new Map<string, { top?: string; at: number }>();
  private states = new Map<string, { state?: CodeState; at: number }>();

  constructor(
    private git: Git = execGit,
    private ttlMs = 10_000,
    private now: () => number = Date.now,
  ) {}

  /** The work tree a folder is in, unless git ignores it there (data, caches): its code is not. */
  async top(folder: string): Promise<string | undefined> {
    const known = this.tops.get(folder);
    if (known && this.now() - known.at < this.ttlMs) return known.top;
    const found = (await this.git(['-C', folder, 'rev-parse', '--show-toplevel']))?.trim() || undefined;
    const ignored = found !== undefined && found !== folder && (await this.git(['-C', found, 'check-ignore', '-q', folder])) !== undefined;
    const top = ignored ? undefined : found;
    this.tops.set(folder, { top, at: this.now() });
    return top;
  }

  async state(top: string): Promise<CodeState | undefined> {
    const known = this.states.get(top);
    if (known && this.now() - known.at < this.ttlMs) return known.state;
    const [status, origin] = await Promise.all([
      this.git(['-C', top, 'status', '--porcelain=v2', '--branch', '--untracked-files=no']),
      this.git(['-C', top, 'remote', 'get-url', 'origin']),
    ]);
    const state = status === undefined ? undefined : parseStatus(top, status, origin);
    this.states.set(top, { state, at: this.now() });
    return state;
  }
}
