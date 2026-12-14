// The `notes` module in the versions the publish-and-update proof uses. Written as code so each
// version is the previous one plus the change the proof is about.

export type Version = '1.0.0' | '1.1.0' | '1.1.1';

const manifest = (version: string): string =>
  `${JSON.stringify(
    {
      name: 'notes',
      version,
      kind: 'feature',
      title: 'Notes',
      description: 'Notes, as a small module to publish and update.',
      stacks: '^1.0.0',
      requires: ['db'],
      databases: ['postgres', 'mysql', 'sqlite'],
      dependencies: { contract: {}, server: {}, web: {}, host: {} },
      server: { entry: './server/index.ts', tables: './server/tables.ts', runs: ['api'] },
      publisher: 'morojs',
      license: 'MIT',
    },
    null,
    2
  )}\n`;

const contract = (version: Version): string => {
  const v1 = version === '1.0.0';
  const withCreate = version !== '1.1.1';
  return `import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const Note = z.object({
  id: z.string(),
  body: z.string(),
${v1 ? '' : '  title: z.string().nullable().optional(),\n'}  createdAt: z.string(),
});

export const contract = defineContract({
  module: 'notes',
  routes: {
    list: { method: 'GET', path: '/', auth: 'public', response: z.array(Note) },
${
  withCreate
    ? `    create: {
      method: 'POST',
      path: '/',
      auth: 'public',
      body: z.object({ body: z.string().min(1).max(500)${v1 ? '' : ', title: z.string().max(100).optional()'} }),
      response: Note,
    },
`
    : ''
}  },
  events: { 'notes.created': z.object({ noteId: z.string() }) },
});
`;
};

const tables = (version: Version): string => `import { table, t } from '@morojs/stacks/kit';

export const notes = table('notes_entries', {
  id: t.id(),
  body: t.string(500),
${version === '1.0.0' ? '' : '  title: t.string(100).nullable(),\n'}  createdAt: t.createdAt(),
});
`;

const index = (
  version: Version
): string => `import { defineModule, newId } from '@morojs/stacks/kit';
import { desc, insertReturning } from '@stack/db';
import { notes } from '@stack/db/schema/notes';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';
import { toNote } from './service.js';

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.routes(contract, {
      list: async () =>
        (await ctx.db.select().from(notes).orderBy(desc(notes.createdAt)).limit(100)).map(toNote),
${
  version === '1.1.1'
    ? ''
    : `      create: async ({ body }) =>
        toNote(
          await insertReturning(ctx.db, notes, {
            id: newId(),
            body: body.body,${version === '1.0.0' ? '' : '\n            title: body.title ?? null,'}
          })
        ),
`
}    });
  },
});
`;

// Lines 1-2 are what the proof edits locally; the 1.1.0 changes sit further down, so they merge.
const service = (version: Version): string => {
  const v1 = version === '1.0.0';
  return `// Helpers for the notes module.
// Keep these free of database access.

export interface NoteRow {
  id: string;
  body: string;
${v1 ? '' : '  title: string | null;\n'}  createdAt: Date;
}

export function toNote(row: NoteRow) {
  return {
    id: row.id,
    body: row.body,
${v1 ? '' : '    title: row.title,\n'}    createdAt: row.createdAt.toISOString(),
  };
}

export function excerpt(body: string, max = 40): string {
  return body.length > max ? \`\${body.slice(0, max)}...\` : body;
}

export function wordCount(body: string): number {
  return body.split(/\\s+/).filter(Boolean).length;
}

export const SERVICE_VERSION = '${v1 ? 'one' : 'two'}';
`;
};

const format = (version: Version): string =>
  `// Limits shared by the routes.\nexport const MAX_BODY = ${version === '1.0.0' ? 500 : 1000};\n`;

const test = `import { afterAll, describe, expect, test } from 'vitest';
import { newId } from '@morojs/stacks/kit';
import { createDb, insertReturning } from '@stack/db';
import { notes } from '@stack/db/schema/notes';
import { toNote } from '../service.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const handle = createDb(url);
afterAll(() => handle.close());

describe('notes', () => {
  test('a stored note comes back as a note', async () => {
    const row = await insertReturning(handle.db, notes, { id: newId(), body: 'hello' });
    expect(toNote(row as never).body).toBe('hello');
  });
});
`;

export function notesFiles(version: Version): Record<string, string> {
  return {
    'module.json': manifest(version),
    'contract/index.ts': contract(version),
    'server/index.ts': index(version),
    'server/tables.ts': tables(version),
    'server/service.ts': service(version),
    'server/format.ts': format(version),
    'server/tests/notes.test.ts': test,
    ...(version === '1.0.0' ? {} : { 'server/extra.ts': "export const extra = 'new in 1.1.0';\n" }),
  };
}
