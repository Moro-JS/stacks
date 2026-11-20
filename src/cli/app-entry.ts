// Edits to the `createApp(...)` call in a project's app entry. Some modules need
// an option on that call (it cannot be set once the app exists), so `add` merges
// the option into the call instead of leaving a manual step. An option the entry
// already sets is never rewritten.
import type { ModuleAppOption } from './module-types.js';

export type AppOptionEdit =
  /** The option was merged into the call; `source` is the new entry. */
  | { state: 'added'; source: string }
  /** The call already sets the key; `same` says whether its value is the module's. */
  | { state: 'kept'; same: boolean }
  /** The call is missing or is not an object literal `add` can extend. */
  | { state: 'manual'; reason: 'no-call' | 'not-literal' };

const CLOSERS: Record<string, string> = { '(': ')', '{': '}', '[': ']' };

/**
 * If a string or comment starts at `i`, the index of its last character;
 * otherwise `i - 1` (nothing to skip). An unterminated one ends at the source's end.
 */
function skipNonCode(source: string, i: number): number {
  const ch = source[i];
  if (ch === '"' || ch === "'" || ch === '`') {
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === '\\') j++;
      else if (source[j] === ch) return j;
    }
    return source.length;
  }
  if (ch === '/' && source[i + 1] === '/') {
    const newline = source.indexOf('\n', i);
    return newline === -1 ? source.length : newline;
  }
  if (ch === '/' && source[i + 1] === '*') {
    const end = source.indexOf('*/', i + 2);
    return end === -1 ? source.length : end + 1;
  }
  return i - 1;
}

/** Index of the bracket that closes the one at `open`, or -1 when unbalanced. */
function closingIndex(source: string, open: number): number {
  const expected: string[] = [];
  for (let i = open; i < source.length; i++) {
    const skipped = skipNonCode(source, i);
    if (skipped >= i) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (CLOSERS[ch]) expected.push(CLOSERS[ch]);
    else if (ch === ')' || ch === '}' || ch === ']') {
      if (expected.pop() !== ch) return -1;
      if (expected.length === 0) return i;
    }
  }
  return -1;
}

/** Index of the `(` of the first `createApp(` call that is code, or -1. */
function findCreateAppCall(source: string): number {
  const call = /createApp\s*\(/y;
  for (let i = 0; i < source.length; i++) {
    const skipped = skipNonCode(source, i);
    if (skipped >= i) {
      i = skipped;
      continue;
    }
    // `createAppEdge(` and `myCreateApp(` are other functions.
    if (source[i] !== 'c' || (i > 0 && /[\w$]/.test(source[i - 1]))) continue;
    call.lastIndex = i;
    const match = call.exec(source);
    if (match) return i + match[0].length - 1;
  }
  return -1;
}

/** The top-level properties of an object literal body, as source ranges. */
function topLevelProperties(body: string): Array<{ start: number; end: number }> {
  const properties: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const skipped = skipNonCode(body, i);
    if (skipped >= i) {
      i = skipped;
      continue;
    }
    if (CLOSERS[body[i]]) {
      const close = closingIndex(body, i);
      if (close === -1) break;
      i = close;
    } else if (body[i] === ',') {
      properties.push({ start, end: i });
      start = i + 1;
    }
  }
  properties.push({ start, end: body.length });
  return properties.filter(p => body.slice(p.start, p.end).trim() !== '');
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** `text` trimmed, minus any comments in front of its first token. */
function withoutLeadingComments(text: string): string {
  let rest = text.trim();
  while (rest.startsWith('//') || rest.startsWith('/*')) {
    rest = rest.slice(skipNonCode(rest, 0) + 1).trim();
  }
  return rest;
}

/**
 * Merge `option` into the entry's `createApp(...)` call:
 *   createApp()                 -> createApp({ key: value })
 *   createApp({ a: 1 })         -> createApp({ key: value, a: 1 })
 * A call that already sets the key is left exactly as written, and so is one
 * whose argument is not a plain object literal (a variable, a spread).
 */
export function applyAppOption(source: string, option: ModuleAppOption): AppOptionEdit {
  const open = findCreateAppCall(source);
  if (open === -1) return { state: 'manual', reason: 'no-call' };
  const close = closingIndex(source, open);
  if (close === -1) return { state: 'manual', reason: 'not-literal' };

  const property = `${option.key}: ${option.value}`;
  const argument = source.slice(open + 1, close);
  if (argument.trim() === '') {
    return {
      state: 'added',
      source: `${source.slice(0, open + 1)}{ ${property} }${source.slice(close)}`,
    };
  }

  // The argument must be one object literal: `{` ... `}` and nothing after it.
  const braceOffset = argument.search(/\S/);
  const brace = open + 1 + braceOffset;
  const braceClose = argument[braceOffset] === '{' ? closingIndex(source, brace) : -1;
  if (braceClose === -1 || !/^\s*,?\s*$/.test(source.slice(braceClose + 1, close))) {
    return { state: 'manual', reason: 'not-literal' };
  }

  const body = source.slice(brace + 1, braceClose);
  const key = new RegExp(`^(?:${option.key}|'${option.key}'|"${option.key}")\\s*(?::|$)`);
  for (const { start, end } of topLevelProperties(body)) {
    const text = withoutLeadingComments(body.slice(start, end));
    if (key.test(text)) {
      const value = text.slice(text.indexOf(':') + 1);
      return { state: 'kept', same: collapse(value) === collapse(option.value) };
    }
    // A spread may already carry the key, and its position decides which value wins.
    if (text.startsWith('...')) return { state: 'manual', reason: 'not-literal' };
  }

  let inserted: string;
  if (body.trim() === '') {
    inserted = `{ ${property} }`;
  } else {
    // Keep the literal's layout: one property per line stays one per line.
    const multiline = /^[ \t]*\r?\n([ \t]*)/.exec(body);
    inserted = multiline
      ? `{\n${multiline[1]}${property},${body}}`
      : `{ ${property},${body.startsWith(' ') ? '' : ' '}${body}}`;
  }
  return {
    state: 'added',
    source: `${source.slice(0, brace)}${inserted}${source.slice(braceClose + 1)}`,
  };
}

/**
 * Index of the last line of the entry's last top-level import statement, or -1.
 * A named import spread over several lines ends on the line that closes its braces.
 */
export function lastImportLine(lines: string[]): number {
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!/^import\s/.test(lines[i])) continue;
    let end = i;
    if (lines[i].includes('{') && !lines[i].includes('}')) {
      while (end < lines.length - 1 && !lines[end].includes('}')) end++;
    }
    last = end;
    i = end;
  }
  return last;
}

/**
 * Make `names` (exports of `@morojs/moro`) available in the entry: add them to
 * its existing named import of the package, or add an import line after the last
 * import when it has none. Names already imported are left alone.
 */
export function addMoroImports(source: string, names: string[]): string {
  if (names.length === 0) return source;
  const named = /^import\s*\{([^}]*)\}\s*from\s*(['"])@morojs\/moro\2;?/m;
  const match = named.exec(source);
  if (!match) {
    const lines = source.split('\n');
    const line = `import { ${names.join(', ')} } from '@morojs/moro';`;
    lines.splice(lastImportLine(lines) + 1, 0, line);
    return lines.join('\n');
  }

  const specifiers = match[1]
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  // The name a specifier binds in the entry: `Y` for `X as Y`.
  const imported = new Set(specifiers.map(s => s.split(/\s+as\s+/).pop()));
  const missing = names.filter(name => !imported.has(name));
  if (missing.length === 0) return source;

  let braces: string;
  if (match[1].includes('\n')) {
    const indent = /\n([ \t]*)\S/.exec(match[1])?.[1] ?? '  ';
    const kept = match[1].replace(/,?\s*$/, ',');
    braces = `${kept}${missing.map(name => `\n${indent}${name},`).join('')}\n`;
  } else {
    braces = ` ${[...specifiers, ...missing].join(', ')} `;
  }
  const statement = match[0].replace(`{${match[1]}}`, () => `{${braces}}`);
  return source.slice(0, match.index) + statement + source.slice(match.index + match[0].length);
}
