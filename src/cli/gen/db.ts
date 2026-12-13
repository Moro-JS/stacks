import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { isTableDef } from '../../kit/tables/index.js';
import { generateDbPackage, type ModuleTables } from '../../codegen/drizzle/index.js';
import type { Project } from '../types.js';

/** This package's own kit entry: `.js` when running from dist, `.ts` from src. */
function kitEntry(): string {
  for (const ext of ['js', 'ts']) {
    const p = fileURLToPath(new URL(`../../kit/index.${ext}`, import.meta.url));
    if (existsSync(p)) return p;
  }
  throw new Error('Cannot locate the kit entry next to the CLI.');
}

function tablesLoader(): ReturnType<typeof createJiti> {
  return createJiti(import.meta.url, {
    alias: { '@morojs/stacks/kit': kitEntry() },
    fsCache: false,
    moduleCache: false,
    interopDefault: false,
  });
}

/** The tables one `tables.ts` exports, without needing a project. */
export async function loadTablesFile(module: string, file: string): Promise<ModuleTables> {
  const exported = await tablesLoader().import<Record<string, unknown>>(file);
  const tables: ModuleTables['tables'] = {};
  for (const key of Object.keys(exported).sort()) {
    if (isTableDef(exported[key])) tables[key] = exported[key] as never;
  }
  return { module, tables };
}

/**
 * Loads each installed module's `tables.ts` with jiti, resolving `@morojs/stacks/kit` to this
 * package's copy, so it works before the project has installed anything. (`loadModuleTables` in
 * the Drizzle generator uses a native import, which can neither read TypeScript nor resolve that
 * specifier in a project without node_modules.)
 */
export async function loadProjectTables(project: Project): Promise<ModuleTables[]> {
  const jiti = tablesLoader();
  const out: ModuleTables[] = [];
  for (const mod of project.modules) {
    const rel = mod.manifest.server?.tables;
    if (!rel) continue;
    const file = join(mod.dir, rel);
    if (!existsSync(file)) {
      throw new Error(
        `Module "${mod.name}" declares server.tables "${rel}", which does not exist.`
      );
    }
    let exported: Record<string, unknown>;
    try {
      exported = await jiti.import<Record<string, unknown>>(file);
    } catch (err) {
      throw new Error(
        `Could not load the tables of module "${mod.name}" (${rel}): ${(err as Error).message}`,
        { cause: err }
      );
    }
    const tables: ModuleTables['tables'] = {};
    for (const key of Object.keys(exported).sort()) {
      const value = exported[key];
      if (isTableDef(value)) tables[key] = value;
    }
    out.push({ module: mod.name, tables });
  }
  return out.sort((a, b) => a.module.localeCompare(b.module));
}

/** The `packages/db/**` file set for the project's dialect, keyed by project-relative path. */
export async function genDb(project: Project): Promise<Record<string, string>> {
  const files = generateDbPackage({
    dialect: project.stack.database,
    modules: await loadProjectTables(project),
    migrationsDir: '../../apps/api/drizzle',
  });
  return Object.fromEntries(
    Object.entries(files).map(([rel, content]) => [`packages/db/${rel}`, content])
  );
}
