/** The code a container serves: its git state read, and what is wrong with it. */
import { describe, it, expect } from 'vitest';
import { CodeReader, codeWarnings, parseStatus, repoName } from './code.js';

const STATUS = ['# branch.oid 6415543240abcdef0123456789abcdef01234567', '# branch.head settings', '# branch.upstream origin/settings', '# branch.ab +2 -410'].join('\n');

describe('the code a container serves', () => {
  it('names a repository by its remote', () => {
    expect(repoName('git@github.com:org/admi-legacy.git')).toBe('admi-legacy');
    expect(repoName('https://github.com/org/admi-legacy/')).toBe('admi-legacy');
    expect(repoName('/srv/git/shop.git')).toBe('shop');
  });

  it('reads the branch, the commit, the upstream and the changes', () => {
    expect(parseStatus('/w', STATUS, 'git@h:o/admi-legacy.git')).toEqual({ path: '/w', repo: 'admi-legacy', branch: 'settings', commit: '641554324', dirty: false, upstream: 'origin/settings', ahead: 2, behind: 410 });
    const changed = parseStatus('/w', `# branch.oid 6415543240abcdef\n# branch.head (detached)\n1 .M N... 100644 100644 100644 a b src/x.php`);
    expect(changed).toEqual({ path: '/w', commit: '641554324', dirty: true });
    expect(parseStatus('/w', '# branch.oid (initial)\n# branch.head main')).toBeUndefined();
  });

  it('warns of another branch than the expected one, of commits behind, of uncommitted changes', () => {
    const code = parseStatus('/w', STATUS, 'x/admi-legacy')!;
    expect(codeWarnings(code)).toEqual(['admi-legacy is 410 commits behind origin/settings (/w)']);
    expect(codeWarnings({ ...code, behind: 0, dirty: true }, 'main')).toEqual(['admi-legacy is on settings, not main (/w)', 'admi-legacy has uncommitted changes (/w)']);
  });

  it('takes a mounted folder for code unless git ignores it, and reads each tree once in a while', async () => {
    const calls: string[][] = [];
    let now = 0;
    const git = async (args: string[]): Promise<string | undefined> => {
      calls.push(args);
      if (args[2] === 'rev-parse') return args[1] === '/nowhere' ? undefined : '/repo\n';
      if (args[2] === 'check-ignore') return args[4] === '/repo/.octopod/data' ? '' : undefined;
      if (args[2] === 'status') return STATUS;
      return 'git@h:o/shop.git\n';
    };
    const reader = new CodeReader(git, 1000, () => now);
    expect(await reader.top('/repo/src')).toBe('/repo');
    expect(await reader.top('/repo')).toBe('/repo');
    expect(await reader.top('/repo/.octopod/data')).toBeUndefined();
    expect(await reader.top('/nowhere')).toBeUndefined();
    expect((await reader.state('/repo'))?.repo).toBe('shop');
    const before = calls.length;
    await reader.state('/repo');
    expect(calls.length).toBe(before);
    now = 2000;
    await reader.state('/repo');
    expect(calls.length).toBe(before + 2);
  });
});
