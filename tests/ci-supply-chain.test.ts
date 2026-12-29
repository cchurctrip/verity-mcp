// Supply-chain rules for the workflow files and for Renovate (issue 68).
//
// A tag such as `v4` can be moved to other code after we chose it. Every action
// and every job image is therefore pinned to a full commit SHA or digest, with
// the version it stands for in a comment. Renovate keeps the pins current, but
// only proposes releases that are at least seven days old.
//
// This test reads text only. It does not ask GitHub whether a SHA exists.

import { describe, expect, it } from 'vitest';
import renovate from '../renovate.json';

declare global {
  interface ImportMeta {
    glob(pattern: string[], options: { query: string; import: string; eager: true }): Record<string, unknown>;
  }
}

const workflows = import.meta.glob(['../.github/workflows/*.yml', '../.github/workflows/*.yaml'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const UBICLOUD = 'ubicloud-standard-2-ubuntu-2404';

function problems(text: string): string[] {
  const found: string[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const at = `line ${i + 1}: ${line.trim()}`;

    const uses = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line);
    if (uses && !uses[1]!.startsWith('./')) {
      if (!/^[^@]+@[0-9a-f]{40}$/.test(uses[1]!)) found.push(`action not pinned to a commit, ${at}`);
      else if (!/^\s+#\s*v\d/.test(uses[2]!)) found.push(`pin without its version, ${at}`);
    }

    const image = /^\s*(?:image|container):\s*(\S+)/.exec(line);
    if (image && !/@sha256:[0-9a-f]{64}$/.test(image[1]!)) found.push(`image not pinned to a digest, ${at}`);

    const runner = /^\s*runs-on:\s*(\S+)/.exec(line);
    if (runner && runner[1] !== UBICLOUD) {
      const reason = /^\s*# CI runner cost policy exception \([^)]+\): \S/;
      if (!reason.test(lines[i - 1] ?? '')) found.push(`runner without a reason, ${at}`);
    }
  });
  return found;
}

describe('workflow files', () => {
  it('finds all the workflow files and the action references in them', () => {
    expect(Object.keys(workflows).length).toBeGreaterThanOrEqual(5);
    const refs = Object.values(workflows).join('\n').match(/^\s*(?:-\s+)?uses:/gm) ?? [];
    expect(refs.length).toBeGreaterThanOrEqual(14);
  });

  it.each(Object.entries(workflows))('%s has no unpinned action, image or unexplained runner', (_path, text) => {
    expect(problems(text)).toEqual([]);
  });

  const sha = 'a'.repeat(40);
  it.each([
    ['a tag', '      - uses: actions/checkout@v4'],
    ['a tag with a SHA only in the comment', `      - uses: actions/checkout@v4 # ${sha}`],
    ['a short SHA', '      - uses: actions/checkout@aaaaaaa # v4'],
    ['a SHA without its version', `        uses: actions/checkout@${sha}`],
    ['a job-level reusable workflow on a branch', '    uses: some/repo/.github/workflows/x.yml@main'],
    ['an image without a digest', '      image: returntocorp/semgrep'],
    ['a GitHub-hosted runner without a reason', '    runs-on: ubuntu-latest'],
  ])('refuses %s', (_name, line) => {
    expect(problems(line)).toHaveLength(1);
  });

  it('accepts a full pin with its version', () => {
    expect(problems(`      - uses: actions/checkout@${sha} # v4`)).toEqual([]);
  });
});

describe('Renovate', () => {
  it('waits at least seven days before it proposes a release', () => {
    const age = (renovate as { minimumReleaseAge?: string }).minimumReleaseAge ?? '';
    expect(age).toMatch(/^\d+ days$/);
    expect(parseInt(age, 10)).toBeGreaterThanOrEqual(7);
  });

  it('has no package rule that shortens the wait', () => {
    expect(renovate.packageRules.filter((rule) => 'minimumReleaseAge' in rule)).toEqual([]);
  });

  it('keeps the action pins current', () => {
    const rule = renovate.packageRules.find((r) => r.matchManagers?.includes('github-actions'));
    expect(rule?.pinDigests).toBe(true);
  });
});
