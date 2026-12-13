// Step 9: publish a module with `pack`, install it, edit it, publish the next version, and update.
// Then the same tools against the real auth module: one copy of its libraries (`doctor`), and
// `migrate --check` and the Next.js type file after removing a module that has web pages.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProject, pack, type PackResult } from '../../../src/cli/index.js';
import {
  CLIENT,
  MORO,
  bin,
  check,
  cli,
  cliOk,
  json,
  postJson,
  setEnv,
  sh,
  sql,
  start,
  terminate,
  useSqliteFile,
  waitFor,
  buildProviderRegistry,
  type Pm,
  type Running,
} from './lib.js';
import { notesFiles, type Version } from './publish-fixtures.js';
import { writeFiles } from './write-files.js';

interface Args {
  parent: string;
  pm: Pm;
  registryDir: string;
  scratch: string;
  ports: { api: number };
  keep: (r: Running) => Running;
  onCleanup: (fn: () => unknown) => void;
}

const failures = (r: PackResult): string =>
  r.checks
    .filter(c => c.status === 'fail')
    .map(c => `${c.id}: ${c.findings.map(f => f.message).join('; ')}`)
    .join('\n');

const packOptions = (a: Args, dir: string, registry: string) => ({
  dir,
  out: registry,
  registry,
  dialects: ['sqlite'],
  packageManager: a.pm,
  link: true,
  linkMoro: MORO,
  linkClient: CLIENT,
  scratchDir: a.scratch,
});

export async function publishAndUpdate(a: Args): Promise<string> {
  const notes: string[] = [];
  const sources = join(a.parent, 'sources');
  const dirOf = async (v: Version): Promise<string> => {
    const dir = join(sources, v);
    await writeFiles(dir, notesFiles(v));
    return dir;
  };
  const registry = await buildProviderRegistry(a.registryDir);

  // pack 1.0.0 into the registry: every check, and the run on SQLite
  const first = await pack(packOptions(a, await dirOf('1.0.0'), registry));
  check(first.ok, `pack notes@1.0.0 failed:\n${failures(first)}`);
  const run = first.checks.find(c => c.id === 'run:sqlite');
  check(run?.status === 'pass', `pack did not run notes@1.0.0 on SQLite: ${JSON.stringify(run)}`);
  check(
    existsSync(join(registry, 'modules/notes/1.0.0.json')),
    'pack did not add notes@1.0.0 to the registry'
  );
  notes.push(`pack 1.0.0 ${(first.checks.reduce((n, c) => n + c.ms, 0) / 1000).toFixed(0)}s`);

  // a project installs it and edits two files
  const root = (
    await createProject({
      name: 'upd1',
      database: 'sqlite',
      packageManager: a.pm,
      registry,
      modules: ['notes'],
      link: true,
      linkMoro: MORO,
      linkClient: CLIENT,
      cwd: a.parent,
    })
  ).root;
  const service = join(root, 'modules/notes/server/service.ts');
  const format = join(root, 'modules/notes/server/format.ts');
  writeFileSync(
    service,
    readFileSync(service, 'utf8').replace(
      '// Keep these free of database access.',
      '// Keep these free of database access (edited in this project).'
    )
  );
  writeFileSync(format, readFileSync(format, 'utf8').replace('= 500', '= 400'));
  const edited = cliOk(['status'], root);
  check(/modified\s+modules\/notes\/server\/service\.ts/.test(edited), `status:\n${edited}`);

  // 1.1.0 packs and publishes; a 1.1.1 that removes a route without a major bump does not
  const second = await pack(packOptions(a, await dirOf('1.1.0'), registry));
  check(second.ok, `pack notes@1.1.0 failed:\n${failures(second)}`);
  const compat = second.checks.find(c => c.id === 'compat');
  check(compat?.status === 'pass', `1.1.0 compatibility: ${JSON.stringify(compat)}`);
  const bad = await pack({ ...packOptions(a, await dirOf('1.1.1'), registry), skipRun: true });
  check(!bad.ok, 'pack accepted notes@1.1.1, which removes the create route without a major bump');
  check(
    /route create .* was removed/.test(failures(bad)),
    `pack did not name the removed route:\n${failures(bad)}`
  );
  check(
    !existsSync(join(registry, 'modules/notes/1.1.1.json')),
    'a failing pack still published notes@1.1.1'
  );
  notes.push('1.1.0 passes, 1.1.1 fails');

  // update
  const listed = cliOk(['update'], root);
  check(/notes\s+1\.0\.0\s+1\.1\.0/.test(listed), `update (list):\n${listed}`);
  const before = readFileSync(service, 'utf8');
  const dry = cliOk(['update', 'notes', '--dry-run'], root);
  check(
    /CONFLICT\s+server\/format\.ts/.test(dry) && /merge\s+server\/service\.ts/.test(dry),
    `dry run:\n${dry}`
  );
  check(/add\s+server\/extra\.ts/.test(dry), `dry run does not plan the new file:\n${dry}`);
  check(
    readFileSync(service, 'utf8') === before &&
      !existsSync(join(root, 'modules/notes/server/extra.ts')),
    'dry run wrote files'
  );

  const updated = cli(['update', 'notes'], root);
  check(
    updated.code === 1,
    `update with a conflict should exit 1, got ${updated.code}\n${updated.out}${updated.err}`
  );
  check(/CONFLICT\s+server\/format\.ts/.test(updated.out), `update output:\n${updated.out}`);
  const merged = readFileSync(service, 'utf8');
  check(
    merged.includes('(edited in this project)') &&
      merged.includes("SERVICE_VERSION = 'two'") &&
      merged.includes('title: row.title'),
    `service.ts lost a change:\n${merged}`
  );
  check(!merged.includes('<<<<<<<'), 'a clean merge has conflict markers');
  const marked = readFileSync(format, 'utf8');
  check(
    marked.includes(
      '<<<<<<< yours\nexport const MAX_BODY = 400;\n=======\nexport const MAX_BODY = 1000;\n>>>>>>> notes@1.1.0'
    ),
    `format.ts has no conflict markers:\n${marked}`
  );
  check(existsSync(join(root, 'modules/notes/server/extra.ts')), 'the new file was not added');
  const lock = JSON.parse(readFileSync(join(root, 'moro.lock.json'), 'utf8')).modules.notes;
  check(lock.version === '1.1.0', `lockfile is at ${lock.version}`);
  const status = cliOk(['status'], root)
    .split('\n')
    .filter(Boolean)
    .map(l => l.replace(/\s+/g, ' '))
    .sort();
  check(
    JSON.stringify(status) ===
      JSON.stringify([
        'modified modules/notes/server/format.ts',
        'modified modules/notes/server/service.ts',
      ]),
    `status should list exactly the two local differences:\n${status.join('\n')}`
  );
  const again = cli(['update', 'notes'], root);
  check(
    again.code !== 0 && /unresolved conflict markers/.test(again.err),
    `a second update ran over conflicts:\n${again.out}${again.err}`
  );

  // resolve, migrate the new column, typecheck, boot, serve the new field
  writeFileSync(format, '// Limits shared by the routes.\nexport const MAX_BODY = 1000;\n');
  const pending = cli(['migrate', '--check'], root);
  check(
    pending.code === 1 && /would be generated/.test(pending.out),
    `migrate --check after the update:\n${pending.out}${pending.err}`
  );
  const migrated = cliOk(['migrate'], root);
  check(/Generated migration/.test(migrated), `migrate:\n${migrated}`);
  const quiet = cli(['migrate', '--check'], root);
  check(
    quiet.code === 0 && /No new migration/.test(quiet.out),
    `migrate --check after migrate:\n${quiet.out}${quiet.err}`
  );
  const db = 'ws_cli_update';
  useSqliteFile(db, join(root, 'data/app.db'));
  const columns = (
    await sql('sqlite', db, "select name from pragma_table_info('notes_entries')")
  ).map(r => r.name);
  check(columns.includes('title'), `the title column is missing: ${columns.join(', ')}`);
  sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], join(root, 'apps/api'));
  sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], join(root, 'apps/web'));
  await setEnv(root, { PORT: String(a.ports.api), HEALTH_PORT: String(a.ports.api + 1) });
  const apiProc = a.keep(
    start(
      bin(root, 'apps/api', 'tsx'),
      ['--env-file=../../.env', 'src/api.ts'],
      join(root, 'apps/api')
    )
  );
  await waitFor(`http://127.0.0.1:${a.ports.api}/health/ready`, apiProc, 'the updated api');
  const created = await postJson(`http://127.0.0.1:${a.ports.api}/api/notes`, {
    body: 'hello',
    title: 'greeting',
  });
  check(
    created.status === 200 && created.body.data.title === 'greeting',
    `POST: ${created.status} ${JSON.stringify(created.body)}`
  );
  const listedNotes = await json(`http://127.0.0.1:${a.ports.api}/api/notes`);
  check(
    (listedNotes.body.data as { title: string | null }[]).some(n => n.title === 'greeting'),
    `GET does not serve the new field: ${JSON.stringify(listedNotes.body)}`
  );
  await terminate(apiProc, 'the updated api');
  // The module's own tests run through the package manager, as in any project.
  const tested = sh(a.pm, ['test'], root);
  check(/Tests\s+\d+ passed/.test(tested), `${a.pm} test:\n${tested.slice(-1500)}`);
  notes.push('update, migrate, boot and tests');
  return notes.join('; ');
}

/** The real auth module: one copy of its libraries, and what `remove` leaves for Next.js. */
export async function authProject(a: Args): Promise<string> {
  const root = (
    await createProject({
      name: 'authp',
      database: 'sqlite',
      packageManager: a.pm,
      registry: 'bundled',
      modules: ['auth'],
      link: true,
      linkMoro: MORO,
      linkClient: CLIENT,
      cwd: a.parent,
    })
  ).root;
  const doctor = cli(['doctor'], root);
  check(
    doctor.code === 0 && /each installed once/.test(doctor.out),
    `doctor on a project with the real auth module:\n${doctor.out}${doctor.err}`
  );
  const quiet = cli(['migrate', '--check'], root);
  check(
    quiet.code === 0 && /No new migration/.test(quiet.out),
    `migrate --check right after create:\n${quiet.out}${quiet.err}`
  );

  // Next.js writes a type file that imports every page; typegen is its cheap way to write it.
  sh(bin(root, 'apps/web', 'next'), ['typegen'], join(root, 'apps/web'));
  check(existsSync(join(root, 'apps/web/.next/types')), 'next typegen wrote no type file');
  const removed = cliOk(['remove', 'auth', '--no-install'], root);
  check(
    /\.next\/types/.test(removed),
    `remove did not say it cleaned the Next.js type file:\n${removed}`
  );
  check(
    !existsSync(join(root, 'apps/web/.next/types')),
    'the stale Next.js type file is still there'
  );
  sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], join(root, 'apps/web'));
  const pending = cli(['migrate', '--check'], root);
  check(
    pending.code === 1 && /would be generated/.test(pending.out),
    `migrate --check after remove:\n${pending.out}${pending.err}`
  );
  cliOk(['migrate'], root);
  const done = cli(['migrate', '--check'], root);
  check(
    done.code === 0 && /No new migration/.test(done.out),
    `migrate --check after migrate:\n${done.out}${done.err}`
  );
  return 'doctor single copy; remove leaves apps/web typechecking; migrate --check reports and clears';
}
