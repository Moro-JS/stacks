// Interactive questions for `create`, asked only when stdin is a terminal.
import { createInterface } from 'node:readline/promises';
import { PROJECT_DIALECTS, type PackageManager, type ProjectDialect } from './types.js';

export interface Prompter {
  choose<T extends string>(question: string, options: readonly T[], fallback: T): Promise<T>;
  close(): void;
}

export function createPrompter(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): Prompter {
  const rl = createInterface({ input, output });
  return {
    async choose<T extends string>(question: string, options: readonly T[], fallback: T) {
      const label = options.map(o => (o === fallback ? `${o} (default)` : o)).join(' / ');
      for (;;) {
        const answer = (await rl.question(`${question} [${label}] `)).trim().toLowerCase();
        if (answer === '') return fallback;
        const hit = options.find(o => o === answer);
        if (hit) return hit;
        output.write(`  Please answer one of: ${options.join(', ')}\n`);
      }
    },
    close: () => rl.close(),
  };
}

export interface CreateAnswers {
  database?: ProjectDialect;
  stack?: string;
  packageManager?: PackageManager;
}

/** Asks only for what is missing. `stacks` is empty when the registry offers none. */
export async function askCreate(
  prompter: Prompter,
  have: CreateAnswers,
  stacks: readonly string[],
  defaultPm: PackageManager
): Promise<CreateAnswers> {
  const out = { ...have };
  out.database ??= await prompter.choose<ProjectDialect>('Database?', PROJECT_DIALECTS, 'postgres');
  if (out.stack === undefined && stacks.length > 0) {
    const none = 'none';
    const picked = await prompter.choose('Stack?', [none, ...stacks], none);
    if (picked !== none) out.stack = picked;
  }
  out.packageManager ??= await prompter.choose<PackageManager>(
    'Package manager?',
    ['pnpm', 'npm'],
    defaultPm
  );
  return out;
}
