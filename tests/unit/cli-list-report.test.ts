import { describe, test, expect } from '@jest/globals';
import { reportList } from '../../src/cli/report.js';
import type { ListResult } from '../../src/cli/commands.js';

const result: ListResult = {
  registries: [
    {
      name: 'default',
      location: 'https://morojs.com/r',
      modules: [
        {
          name: 'billing',
          kind: 'feature',
          title: 'Billing & plans',
          description:
            'Plans, subscriptions and invoices on Stripe, with a mock mode for development, and a very long tail to wrap.',
          latest: '1.1.0',
          versions: ['1.0.0', '1.1.0'],
          provides: ['entitlements'],
          requires: ['db', 'identity'],
          databases: ['postgres'],
          publisher: 'morojs',
          installed: true,
          installedVersion: '1.0.0',
        },
        {
          name: 'old-module',
          kind: 'provider',
          slot: 'cache',
          description: 'A module from a registry that has no titles.',
          latest: '1.0.0',
          versions: ['1.0.0'],
          provides: [],
          requires: [],
          databases: [],
          publisher: 'x',
          installed: false,
        },
      ],
      stacks: [
        { name: 'saas', title: 'SaaS starter', description: 'Sign-in, organizations and plans.' },
      ],
    },
  ],
};

describe('reportList', () => {
  test('puts name, title, kind and version on one line and the description under it', () => {
    const lines = reportList(result);
    expect(lines).toContain(
      '  * 1.0.0   billing         Billing & plans             feature   1.1.0'
    );
    expect(lines).toContain(
      '  ' + ' '.repeat(10) + 'old-module'.padEnd(16) + ' '.repeat(28) + 'provider  1.0.0'.trimEnd()
    );
    expect(lines).toContain('    saas          SaaS starter');
    expect(lines).toContain('            Sign-in, organizations and plans.');
  });

  test('no line is wider than 100 columns, and long descriptions wrap', () => {
    const lines = reportList(result);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
    const billing = lines.findIndex(l => l.includes('Billing & plans'));
    expect(lines[billing + 1]).toMatch(/^ {12}Plans, subscriptions/);
    expect(lines[billing + 2]).toMatch(/^ {12}\S/);
  });
});
