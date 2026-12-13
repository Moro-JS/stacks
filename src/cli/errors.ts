// Typed errors the commands throw; only bin.ts turns them into output and exit codes.
export type CliErrorKind = 'usage' | 'project' | 'input' | 'command';

export class CliError extends Error {
  /** What the user can do about it, shown under the message. */
  readonly hint?: string;
  constructor(
    readonly kind: CliErrorKind,
    message: string,
    hint?: string
  ) {
    super(message);
    this.name = 'CliError';
    this.hint = hint;
  }
}

/** A command line that cannot be understood: unknown flag, missing argument. */
export class UsageError extends CliError {
  constructor(message: string, hint?: string) {
    super('usage', message, hint);
    this.name = 'UsageError';
  }
}

export class NotInProjectError extends CliError {
  constructor(from: string) {
    super(
      'project',
      `No ${'moro.stack.json'} found in ${from} or any folder above it.`,
      'Run this inside a project made by "morojs-stacks create", or create one first.'
    );
    this.name = 'NotInProjectError';
  }
}

/** A request that is well-formed but cannot be carried out: existing folder, unknown module. */
export class InputError extends CliError {
  constructor(message: string, hint?: string) {
    super('input', message, hint);
    this.name = 'InputError';
  }
}

/** A child process failed; `output` is what it printed. */
export class CommandFailedError extends CliError {
  constructor(
    message: string,
    readonly output: string,
    hint?: string
  ) {
    super('command', message, hint);
    this.name = 'CommandFailedError';
  }
}
