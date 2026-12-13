// Run with: npx tsx tests/integration/cli-project/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/ (npm run build).
//
// Creates real projects with the tool (public functions and the bin), installs them with the real
// package manager, and runs several api and worker processes against one database. Ports 36600-36699.
import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createProject } from '../../../src/cli/index.js';
import { beginRun, type RunTemp } from '../_lib/temp.js';
import {
  CLIENT,
  CheckFailure,
  MORO,
  bin,
  buildFixtureRegistry,
  check,
  cli,
  activeJobsOf,
  childPids,
  killGroup,
  cliOk,
  databaseEnv,
  dialectArg,
  dropDatabase,
  json,
  postJson,
  processesMentioning,
  resetDatabase,
  setEnv,
  sh,
  sleep,
  start,
  tablesIn,
  terminate,
  useSqliteFile,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from './lib.js';
import { lifecycle } from './lifecycle.js';
import { runDev } from './dev-step.js';
import { authProject, publishAndUpdate } from './update-step.js';

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

interface Entry {
  kind: string;
  ref: string;
}
interface StepOutcome {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

const origin = (port: number): string => `http://127.0.0.1:${port}`;

async function entries(apiPort: number): Promise<Entry[]> {
  const r = await json(`${origin(apiPort)}/api/audit/entries`);
  check(r.status === 200, `GET /api/audit/entries returned ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.data as Entry[];
}

async function until<T>(what: string, ms: number, fn: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (err) {
      last = err;
    }
    await sleep(250);
  }
  throw new CheckFailure(
    `timed out after ${ms}ms waiting for ${what}${last ? ` (last error: ${String(last)})` : ''}`
  );
}

async function runCombination(
  dialect: Dialect,
  pm: Pm,
  slot: number,
  registry: string,
  temp: RunTemp
) {
  const outcomes: StepOutcome[] = [];
  const base = 36600 + slot * 20;
  const p = {
    apiA: base,
    apiB: base + 1,
    workerA: base + 2,
    workerB: base + 3,
    p2Api: base + 4,
    p2Health: base + 5,
    devApi: base + 6,
    devHealth: base + 7,
    devWeb: base + 8,
    api2: base + 10,
  };
  const tag = `${pm}/${dialect}`;
  // Real path: the bin sees its working directory resolved, and relative path sources must agree.
  const parent = temp.dir(`${pm}-${dialect}`);
  await mkdir(parent, { recursive: true });
  const db1 = `ws_cli_${pm}_${dialect}`;
  const db2 = `${db1}_2`;
  temp.onCleanup(() => dropDatabase(dialect, db1));
  temp.onCleanup(() => dropDatabase(dialect, db2));
  const running: Running[] = [];
  const keep = (r: Running): Running => (running.push(r), temp.track(r), r);
  let root = '';
  let created = false;
  let failedDb = false;

  const step = async (
    id: string,
    name: string,
    fn: () => Promise<string | void>
  ): Promise<boolean> => {
    const t0 = Date.now();
    try {
      const detail = (await fn()) ?? '';
      outcomes.push({ step: `${id} ${name}`, ok: true, ms: Date.now() - t0, detail });
      console.log(
        `  ok   ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? ` - ${detail}` : ''}`
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      outcomes.push({ step: `${id} ${name}`, ok: false, ms: Date.now() - t0, detail: msg });
      console.log(
        `  FAIL ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${msg.replace(/^/gm, '       ')}`
      );
      return false;
    }
  };
  const skip = (id: string, name: string, why: string): void => {
    outcomes.push({ step: `${id} ${name}`, ok: false, ms: 0, detail: `skipped: ${why}` });
    console.log(`  SKIP ${id} ${name}: ${why}`);
  };
  // A step that does not apply to this combination is not a failure; a step skipped because an
  // earlier one failed is.
  const notApplicable = (id: string, name: string, why: string): void => {
    outcomes.push({ step: `${id} ${name}`, ok: true, ms: 0, detail: `not applicable: ${why}` });
    console.log(`  n/a  ${id} ${name}: ${why}`);
  };

  console.log(`\n[${tag}] working in ${parent}`);
  try {
    // `--only-update` runs just steps 9 and 10, which do not need the project of steps 1-8.
    if (process.argv.includes('--only-update') && dialect === 'sqlite') {
      const args = {
        parent,
        pm,
        registryDir: temp.dir(`publish-${pm}`),
        scratch: temp.dir(`pack-${pm}`),
        ports: { api: p.api2 },
        keep,
        onCleanup: temp.onCleanup,
      };
      await step('9', 'pack, publish, edit and update a module', () => publishAndUpdate(args));
      await step('10', 'real auth module: one copy, remove, migrate --check', () =>
        authProject(args)
      );
      return { tag, outcomes };
    }
    await step('1', 'create, install, typecheck, gen --check, doctor, status', async () => {
      const t0 = Date.now();
      const r = await createProject({
        name: 'proj1',
        database: dialect,
        packageManager: pm,
        registry,
        modules: ['notes', 'audit'],
        link: true,
        linkMoro: MORO,
        linkClient: CLIENT,
        cwd: parent,
      });
      root = r.root;
      const installMs = r.install?.ms ?? 0;
      check(r.install, 'create did not run the package manager');
      check(
        r.migration && existsSync(join(root, 'apps/api/drizzle/meta/_journal.json')),
        'create did not generate the first migration after installing'
      );
      created = true;
      // Each check runs even when an earlier one fails, so one defect does not hide the others.
      const problems: string[] = [];
      const soft = (what: string, fn: () => void): void => {
        try {
          fn();
        } catch (err) {
          problems.push(`${what}: ${(err as Error).message}`);
        }
      };
      soft('tsc apps/api', () =>
        sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], join(root, 'apps/api'))
      );
      soft('tsc apps/web', () =>
        sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], join(root, 'apps/web'))
      );
      soft('gen --check', () => {
        const g = cliOk(['gen', '--check'], root);
        check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
      });
      soft('doctor', () => {
        const d = cliOk(['doctor'], root);
        check(/All checks passed/.test(d), `doctor output:\n${d}`);
      });
      soft('status', () => {
        const s = cliOk(['status'], root);
        check(/No changes/.test(s), `status reported changes:\n${s}`);
      });
      check(problems.length === 0, problems.join('\n---\n'));
      return `create ${((Date.now() - t0) / 1000).toFixed(1)}s total, ${pm} install ${(installMs / 1000).toFixed(1)}s`;
    });
    if (!created) {
      for (const [id, n] of [
        ['2', 'migrate'],
        ['3-6', 'multi-process run'],
        ['7', 'module lifecycle'],
        ['8', 'dev'],
      ])
        skip(id, n, 'step 1 failed');
      return { tag, outcomes };
    }

    // A SQLite project runs on its own default file, <project>/data/app.db, so the proof
    // never sets DATABASE_URL for it: that default is part of what is being proved.
    if (dialect === 'sqlite') useSqliteFile(db1, join(root, 'data/app.db'));
    const envFor = (port: number, health: number): Record<string, string> => ({
      PORT: String(port),
      HEALTH_PORT: String(health),
    });

    const ok2 = await step(
      '2',
      'migrate creates the tables; a second migrate does nothing',
      async () => {
        await resetDatabase(dialect, db1);
        await setEnv(root, { ...databaseEnv(dialect, db1), ...envFor(p.apiA, p.workerA) });
        // create already generated the first migration (checked in step 1), so migrate has
        // nothing to generate and only applies it.
        const out = cliOk(['migrate'], root);
        check(
          /No schema changes/.test(out) && /Migrations applied/.test(out),
          `first migrate should only apply the migration create generated:\n${out}`
        );
        const tables = await tablesIn(dialect, db1);
        for (const t of ['notes_notes', 'audit_entries', 'queue_db_jobs']) {
          check(tables.includes(t), `table ${t} missing; found ${tables.join(', ')}`);
        }
        const before = (await readdir(join(root, 'apps/api/drizzle'))).sort();
        const again = cliOk(['migrate'], root);
        check(/No schema changes/.test(again), `second migrate:\n${again}`);
        const after = (await readdir(join(root, 'apps/api/drizzle'))).sort();
        check(
          JSON.stringify(before) === JSON.stringify(after),
          `second migrate changed ${before} -> ${after}`
        );
        const c = cli(['migrate', '--check'], root);
        check(c.code === 0, `migrate --check reported a pending migration:\n${c.out}${c.err}`);
        if (dialect === 'sqlite') {
          check(
            existsSync(join(root, 'data/app.db')),
            'migrate did not create <project>/data/app.db, the file DATABASE_URL names'
          );
        }
        return `tables: ${tables.length}`;
      }
    );
    failedDb = !ok2;

    if (failedDb) {
      skip('3-6', 'multi-process run', 'step 2 failed');
    } else {
      const apiDir = join(root, 'apps/api');
      const tsx = bin(root, 'apps/api', 'tsx');
      const args = (file: string): string[] => ['--env-file=../../.env', file];
      let apiA: Running | undefined,
        apiB: Running | undefined,
        workerA: Running | undefined,
        workerB: Running | undefined;

      const ok3 = await step('3', 'start two api and two worker processes', async () => {
        apiA = keep(start(tsx, args('src/api.ts'), apiDir, { PORT: String(p.apiA) }));
        apiB = keep(start(tsx, args('src/api.ts'), apiDir, { PORT: String(p.apiB) }));
        workerA = keep(
          start(tsx, args('src/worker.ts'), apiDir, {
            HEALTH_PORT: String(p.workerA),
            AUDIT_HANDLER_DELAY_MS: '200',
          })
        );
        workerB = keep(
          start(tsx, args('src/worker.ts'), apiDir, {
            HEALTH_PORT: String(p.workerB),
            AUDIT_HANDLER_DELAY_MS: '200',
          })
        );
        await Promise.all([
          waitFor(`${origin(p.apiA)}/health/ready`, apiA, 'api A'),
          waitFor(`${origin(p.apiB)}/health/ready`, apiB, 'api B'),
          waitFor(`${origin(p.workerA)}/health`, workerA, 'worker A'),
          waitFor(`${origin(p.workerB)}/health`, workerB, 'worker B'),
        ]);
      });

      if (!ok3) {
        skip('4-6', 'behaviour of the running processes', 'step 3 failed');
      } else {
        await step('4', 'shared data, event delivery, rollback, schedule', async () => {
          const created = await postJson(`${origin(p.apiA)}/api/notes`, { body: 'hello' });
          check(
            created.status === 200,
            `POST /api/notes: ${created.status} ${JSON.stringify(created.body)}`
          );
          const id = created.body.data.id as string;
          const listed = await json(`${origin(p.apiB)}/api/notes`);
          check(
            (listed.body.data as { id: string }[]).some(n => n.id === id),
            `note ${id} created on api A is not listed by api B`
          );
          await until('the audit entry for the note', 20_000, async () =>
            (await entries(p.apiB)).some(e => e.kind === 'note' && e.ref === id) ? true : undefined
          );
          await sleep(4000); // a duplicate delivery would show up within a poll or two
          const count = (await entries(p.apiB)).filter(
            e => e.kind === 'note' && e.ref === id
          ).length;
          check(
            count === 1,
            `FINDING: ${count} audit entries for one notes.created event with two workers (expected 1)`
          );

          const failed = await postJson(`${origin(p.apiA)}/api/notes/fail`, {
            body: 'rollback-me',
          });
          check(
            failed.status >= 400,
            `POST /api/notes/fail returned ${failed.status}, expected an error`
          );
          await sleep(4000);
          const all = (await json(`${origin(p.apiB)}/api/notes`)).body.data as {
            id: string;
            body: string;
          }[];
          check(!all.some(n => n.body === 'rollback-me'), 'the failed request left a note behind');
          const noteEntries = (await entries(p.apiB)).filter(e => e.kind === 'note');
          const orphan = noteEntries.filter(e => !all.some(n => n.id === e.ref));
          check(
            orphan.length === 0,
            `audit entries for notes that do not exist (event survived the rollback): ${JSON.stringify(orphan)}`
          );
          check(
            noteEntries.length === all.length,
            `${noteEntries.length} note entries for ${all.length} notes`
          );

          await sleep(6000);
          const ticks = (await entries(p.apiA)).filter(e => e.kind === 'tick').map(e => e.ref);
          const distinct = new Set(ticks);
          check(distinct.size >= 4, `only ${distinct.size} distinct ticks recorded`);
          check(
            distinct.size === ticks.length,
            `FINDING: ${ticks.length - distinct.size} duplicate tick refs across two workers (${ticks.length} entries, ${distinct.size} distinct)`
          );
          return `${distinct.size} distinct ticks, no duplicates`;
        });

        await step(
          '5',
          'kill a worker mid-burst; every note gets exactly one audit entry',
          async () => {
            const posts = Array.from({ length: 20 }, (_, i) =>
              postJson(`${origin(i % 2 ? p.apiA : p.apiB)}/api/notes`, { body: `burst-${i}` })
            );
            // Kill the worker once it holds claimed jobs, so recovery goes through the lease.
            const pids = [workerA!.child.pid!, ...childPids(workerA!.child.pid!)];
            let claimed = 0;
            for (let i = 0; i < 150 && claimed === 0; i++) {
              claimed = await activeJobsOf(dialect, db1, pids);
              if (claimed === 0) await sleep(20);
            }
            const killedAt = Date.now();
            killGroup(workerA!);
            const ids = (await Promise.all(posts)).map(r => {
              check(r.status === 200, `burst POST returned ${r.status}`);
              return r.body.data.id as string;
            });
            const seen = new Map<string, number>();
            let complete = 0;
            await until('all 20 notes audited', 90_000, async () => {
              const e = (await entries(p.apiA)).filter(x => x.kind === 'note');
              for (const id of ids) seen.set(id, e.filter(x => x.ref === id).length);
              complete = [...seen.values()].filter(n => n >= 1).length;
              return complete === ids.length ? true : undefined;
            });
            const recoveredAfter = Date.now() - killedAt;
            await sleep(5000);
            const e = (await entries(p.apiA)).filter(x => x.kind === 'note');
            const dupes = ids.filter(id => e.filter(x => x.ref === id).length !== 1);
            check(
              dupes.length === 0,
              `FINDING: after SIGKILL of a worker, ${dupes.length} of 20 notes do not have exactly one audit entry: ${dupes.map(d => `${d}=${e.filter(x => x.ref === d).length}`).join(', ')} (all had one by ${recoveredAfter}ms)`
            );
            return `worker A held ${claimed} active job(s) when killed; all 20 audited ${(recoveredAfter / 1000).toFixed(1)}s after the kill`;
          }
        );

        await step('6', 'SIGTERM stops everything within 10s', async () => {
          const ended = [
            `api A ${await terminate(apiA!, 'api A')}`,
            `api B ${await terminate(apiB!, 'api B')}`,
            `worker B ${await terminate(workerB!, 'worker B')}`,
          ];
          return ended.join('; ');
        });
      }
    }

    await step('7', 'module lifecycle across two projects', () =>
      lifecycle({ root, parent, parentTag: tag, registry, pm, dialect, db2, ports: p, keep })
    );

    if (failedDb) skip('8', 'dev', 'step 2 failed');
    else
      await step('8', 'dev --no-services runs api, worker and web, stops on SIGINT', () =>
        runDev({ root, dialect, db: db1, ports: p, keep })
      );

    // Publishing and updating run on SQLite, where a project needs no database server.
    if (dialect === 'sqlite') {
      const args = {
        parent,
        pm,
        registryDir: temp.dir(`publish-${pm}`),
        scratch: temp.dir(`pack-${pm}`),
        ports: { api: p.api2 },
        keep,
        onCleanup: temp.onCleanup,
      };
      await step('9', 'pack, publish, edit and update a module', () => publishAndUpdate(args));
      await step('10', 'real auth module: one copy, remove, migrate --check', () =>
        authProject(args)
      );
    } else {
      notApplicable('9-10', 'pack and update', 'they run on SQLite');
    }
  } finally {
    for (const r of running) if (!r.exited()) killGroup(r);
  }
  return { tag, outcomes };
}

const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = dialectArg();
const temp = beginRun('cliproj');
const results: Awaited<ReturnType<typeof runCombination>>[] = [];
try {
  const registry = await buildFixtureRegistry(temp.dir('registry'));
  let slot = 0;
  for (const pm of pms)
    for (const dialect of dialects)
      results.push(await runCombination(dialect, pm, slot++, registry, temp));
} catch (err) {
  console.error(err);
  await temp.finish(true);
  process.exit(1);
}

console.log('\nSummary');
let failed = false;
for (const r of results) {
  const bad = r.outcomes.filter(o => !o.ok);
  failed ||= bad.length > 0;
  console.log(
    `  ${bad.length ? 'FAIL' : 'ok  '} ${r.tag}: ${r.outcomes.length - bad.length}/${r.outcomes.length} steps`
  );
  for (const o of r.outcomes) {
    console.log(
      `        ${o.detail.startsWith('not applicable') ? 'n/a ' : o.ok ? 'ok  ' : o.detail.startsWith('skipped') ? 'skip' : 'FAIL'} ${o.step.padEnd(70)} ${(o.ms / 1000).toFixed(1).padStart(6)}s`
    );
  }
}
await temp.finish(failed);
process.exit(failed ? 1 : 0);
