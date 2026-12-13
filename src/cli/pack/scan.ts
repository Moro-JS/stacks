// A small lexer for module source: finds import specifiers and `process.env` reads without a
// TypeScript dependency. It understands comments, strings, template literals and regex literals
// well enough for the shapes module code uses; an unclosed quote (an apostrophe in JSX text) is
// treated as punctuation instead of swallowing the rest of the file.

interface Tok {
  t: 'w' | 'p' | 's';
  v: string;
  line: number;
  /** A template literal with `${}` parts: its value is not a usable specifier. */
  dynamic?: boolean;
}

const REGEX_AFTER_WORD = new Set([
  'return',
  'typeof',
  'case',
  'in',
  'of',
  'delete',
  'void',
  'throw',
]);

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  const isWordStart = (c: string) => /[A-Za-z_$]/.test(c);
  const isWord = (c: string) => /[\w$]/.test(c);
  while (i < n) {
    const c = src[i];
    if (c === '\n') {
      line++;
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let closed = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') j += 2;
        else if (src[j] === c) {
          closed = true;
          break;
        } else j++;
      }
      if (closed) {
        out.push({ t: 's', v: src.slice(i + 1, j), line });
        i = j + 1;
      } else {
        out.push({ t: 'p', v: c, line });
        i++;
      }
    } else if (c === '`') {
      const startLine = line;
      let j = i + 1;
      let dynamic = false;
      while (j < n && src[j] !== '`') {
        if (src[j] === '\\') j++;
        else if (src[j] === '$' && src[j + 1] === '{') {
          dynamic = true;
          let depth = 1;
          j += 2;
          while (j < n && depth > 0) {
            if (src[j] === '{') depth++;
            else if (src[j] === '}') depth--;
            else if (src[j] === '\n') line++;
            j++;
          }
          continue;
        }
        if (src[j] === '\n') line++;
        j++;
      }
      out.push({ t: 's', v: dynamic ? '' : src.slice(i + 1, j), line: startLine, dynamic });
      i = j + 1;
    } else if (c === '/') {
      const prev = out[out.length - 1];
      const regexOk =
        !prev ||
        (prev.t === 'p' && !')]}'.includes(prev.v)) ||
        (prev.t === 'w' && REGEX_AFTER_WORD.has(prev.v));
      let end = -1;
      if (regexOk) {
        let j = i + 1;
        let cls = false;
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') j++;
          else if (src[j] === '[') cls = true;
          else if (src[j] === ']') cls = false;
          else if (src[j] === '/' && !cls) {
            end = j;
            break;
          }
          j++;
        }
      }
      if (end > 0) {
        i = end + 1;
        while (i < n && isWord(src[i])) i++;
        out.push({ t: 'p', v: '/re/', line });
      } else {
        out.push({ t: 'p', v: '/', line });
        i++;
      }
    } else if (isWordStart(c)) {
      let j = i + 1;
      while (j < n && isWord(src[j])) j++;
      out.push({ t: 'w', v: src.slice(i, j), line });
      i = j;
    } else if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(src[j])) j++;
      out.push({ t: 'w', v: src.slice(i, j), line });
      i = j;
    } else {
      out.push({ t: 'p', v: c, line });
      i++;
    }
  }
  return out;
}

export interface ImportRef {
  specifier: string;
  line: number;
}

export interface EnvRead {
  /** The key for `process.env.KEY` and `process.env['KEY']`; undefined for any other read. */
  key?: string;
  line: number;
}

export interface ScanResult {
  imports: ImportRef[];
  envReads: EnvRead[];
}

/** Import specifiers (static, `export … from`, dynamic with a literal, `require`) and env reads. */
export function scanSource(src: string): ScanResult {
  const toks = tokenize(src);
  const imports: ImportRef[] = [];
  const envReads: EnvRead[] = [];
  const at = (k: number): Tok | undefined => toks[k];
  const literal = (k: number): Tok | undefined =>
    at(k)?.t === 's' && !at(k)!.dynamic ? at(k) : undefined;
  for (let k = 0; k < toks.length; k++) {
    const tok = toks[k];
    if (tok.t !== 'w') continue;
    const prev = at(k - 1);
    // `a.import` is a property; `...process.env` (a spread) is not.
    const afterDot = prev?.t === 'p' && prev.v === '.' && at(k - 2)?.v !== '.';
    if (tok.v === 'import' && !afterDot) {
      const next = at(k + 1);
      if (literal(k + 1)) imports.push({ specifier: next!.v, line: next!.line });
      else if (next?.v === '(' && literal(k + 2) && [')', ','].includes(at(k + 3)?.v ?? ''))
        imports.push({ specifier: at(k + 2)!.v, line: at(k + 2)!.line });
    } else if (tok.v === 'from' && !afterDot && literal(k + 1)) {
      imports.push({ specifier: at(k + 1)!.v, line: at(k + 1)!.line });
    } else if (
      tok.v === 'require' &&
      !afterDot &&
      at(k + 1)?.v === '(' &&
      literal(k + 2) &&
      at(k + 3)?.v === ')'
    ) {
      imports.push({ specifier: at(k + 2)!.v, line: at(k + 2)!.line });
    } else if (tok.v === 'process' && !afterDot && at(k + 1)?.v === '.' && at(k + 2)?.v === 'env') {
      const a = at(k + 3);
      if (a?.v === '.' && at(k + 4)?.t === 'w')
        envReads.push({ key: at(k + 4)!.v, line: tok.line });
      else if (a?.v === '[' && literal(k + 4) && at(k + 5)?.v === ']')
        envReads.push({ key: at(k + 4)!.v, line: tok.line });
      else envReads.push({ line: tok.line });
    }
  }
  return { imports, envReads };
}

/** `lodash/fp` -> `lodash`, `@scope/pkg/sub` -> `@scope/pkg`. */
export function packageOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}
