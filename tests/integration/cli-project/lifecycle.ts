// Step 7: edit a module, move it to a second project by path, remove it, and try to remove the queue.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProject } from '../../../src/cli/index.js';
import {
  CLIENT,
  MORO,
  bin,
  check,
  cli,
  cliOk,
  json,
  setEnv,
  sh,
  start,
  databaseEnv,
  useSqliteFile,
  terminate,
  waitFor,
  resetDatabase,
  type Dialect,
  type Pm,
  type Running,
} from './lib.js';

interface Args {
  root: string;
  parent: string;
  parentTag: string;
  registry: string;
  pm: Pm;
  dialect: Dialect;
  db2: string;
  ports: { p2Api: number; p2Health: number };
  keep: (r: Running) => Running;
}

export async function lifecycle(a: Args): Promise<string> {
  const edited = join(a.root, 'modules/notes/server/index.ts');
  appendFileSync(edited, '\n// edited in project 1\n');
  const st = cliOk(['status'], a.root);
  check(
    /modified\s+modules\/notes\/server\/index\.ts/.test(st),
    `status did not report the edit:\n${st}`
  );
  const df = cliOk(['diff', 'notes'], a.root);
  check(df.includes('+// edited in project 1'), `diff did not show the change:\n${df}`);

  const p2 = (
    await createProject({
      name: 'proj2',
      database: a.dialect,
      packageManager: a.pm,
      registry: a.registry,
      modules: ['audit'],
      link: true,
      linkMoro: MORO,
      linkClient: CLIENT,
      cwd: a.parent,
    })
  ).root;

  const added = cliOk(['add', join(a.root, 'modules/notes')], p2);
  check(/Installed notes@1\.0\.0/.test(added), `add output:\n${added}`);
  check(
    readFileSync(join(p2, 'modules/notes/server/index.ts'), 'utf8').includes(
      '// edited in project 1'
    ),
    'the edited file did not come across'
  );
  const lock = JSON.parse(readFileSync(join(p2, 'moro.lock.json'), 'utf8'));
  const src = lock.modules.notes.source as { type: string; path: string };
  check(
    src.type === 'path' && src.path === '../proj1/modules/notes',
    `lockfile source is ${JSON.stringify(src)}, expected a relative path source ../proj1/modules/notes`
  );
  check(
    readFileSync(join(p2, 'apps/api/src/modules.gen.ts'), 'utf8').includes('notes'),
    'gen did not run: modules.gen.ts does not mention notes'
  );
  sh(bin(p2, 'apps/api', 'tsc'), ['--noEmit'], join(p2, 'apps/api'));
  const problems: string[] = [];
  try {
    sh(bin(p2, 'apps/web', 'tsc'), ['--noEmit'], join(p2, 'apps/web'));
  } catch (err) {
    problems.push(`tsc apps/web: ${(err as Error).message}`);
  }
  check(
    /No changes/.test(cliOk(['status'], p2)),
    'project 2 status reports changes right after add'
  );

  if (a.dialect === 'sqlite') useSqliteFile(a.db2, join(p2, 'data/app.db'));
  await resetDatabase(a.dialect, a.db2);
  await setEnv(p2, {
    ...databaseEnv(a.dialect, a.db2),
    PORT: String(a.ports.p2Api),
    HEALTH_PORT: String(a.ports.p2Health),
  });
  cliOk(['migrate'], p2);
  const tsx = bin(p2, 'apps/api', 'tsx');
  const apiDir = join(p2, 'apps/api');
  let api = a.keep(start(tsx, ['--env-file=../../.env', 'src/api.ts'], apiDir));
  await waitFor(`http://127.0.0.1:${a.ports.p2Api}/health/ready`, api, 'project 2 api');
  const notes = await json(`http://127.0.0.1:${a.ports.p2Api}/api/notes`);
  check(
    notes.status === 200 && Array.isArray(notes.body.data),
    `/api/notes in project 2: ${notes.status} ${JSON.stringify(notes.body)}`
  );
  await terminate(api, 'project 2 api');

  const removed = cliOk(['remove', 'notes'], p2);
  check(/Removed notes/.test(removed), `remove output:\n${removed}`);
  check(
    /nothing to do/i.test(cliOk(['gen', '--check'], p2)),
    'gen --check is not clean after remove'
  );
  api = a.keep(start(tsx, ['--env-file=../../.env', 'src/api.ts'], apiDir));
  const worker = a.keep(start(tsx, ['--env-file=../../.env', 'src/worker.ts'], apiDir));
  await waitFor(
    `http://127.0.0.1:${a.ports.p2Api}/health/ready`,
    api,
    'project 2 api after remove'
  );
  await waitFor(
    `http://127.0.0.1:${a.ports.p2Health}/health`,
    worker,
    'project 2 worker after remove'
  );
  const audit = await json(`http://127.0.0.1:${a.ports.p2Api}/api/audit/entries`);
  check(audit.status === 200, `audit after removing notes: ${audit.status}`);
  const gone = await json(`http://127.0.0.1:${a.ports.p2Api}/api/notes`);
  check(gone.status === 404, `/api/notes after remove returned ${gone.status}, expected 404`);
  await terminate(api, 'project 2 api');
  await terminate(worker, 'project 2 worker');

  const q = cli(['remove', 'queue-db', '--no-install'], p2);
  check(
    q.code !== 0 && /queue/.test(q.err),
    `removing queue-db was not refused with a reason (exit ${q.code})\n${q.out}\n${q.err}`
  );
  check(problems.length === 0, problems.join('\n---\n'));
  return `queue-db refusal: ${q.err.split('\n')[0]}`;
}
