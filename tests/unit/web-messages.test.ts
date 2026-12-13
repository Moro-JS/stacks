import { describe, test, expect } from '@jest/globals';
import {
  createShell,
  createT,
  defineWebModule,
  resolveLocale,
  WebModuleError,
  type Messages,
} from '../../src/web/index.js';

const catalog = (m: Messages) => () => Promise.resolve({ default: m });

describe('loadMessages', () => {
  const calls: string[] = [];
  const counted = (tag: string, m: Messages) => () => {
    calls.push(tag);
    return Promise.resolve({ default: m });
  };
  const one = defineWebModule({
    name: 'one',
    messages: {
      en: counted('one:en', { 'one.a': 'A', 'one.b': 'B' }),
      fr: counted('one:fr', { 'one.a': 'Ah' }),
    },
  });
  const two = defineWebModule({ name: 'two', messages: { en: catalog({ 'two.x': 'X' }) } });
  const none = defineWebModule({ name: 'none' });
  const shell = createShell([one, two, none]);

  test('merges every module for the locale', async () => {
    expect(await shell.loadMessages('en')).toEqual({ 'one.a': 'A', 'one.b': 'B', 'two.x': 'X' });
  });

  test('falls back to en per key and per module', async () => {
    expect(await shell.loadMessages('fr')).toEqual({ 'one.a': 'Ah', 'one.b': 'B', 'two.x': 'X' });
    expect(await shell.loadMessages('de')).toEqual({ 'one.a': 'A', 'one.b': 'B', 'two.x': 'X' });
  });

  test('project overrides win, and may add keys', async () => {
    const out = await shell.loadMessages('en', { 'one.a': 'Mine', 'shell.title': 'Home' });
    expect(out['one.a']).toBe('Mine');
    expect(out['shell.title']).toBe('Home');
    expect(out['one.b']).toBe('B');
  });

  test('catalogs are loaded once', async () => {
    calls.length = 0;
    await shell.loadMessages('en');
    await shell.loadMessages('en');
    expect(calls).toEqual([]);
  });

  test('a key outside the module namespace is rejected', async () => {
    const bad = createShell([
      defineWebModule({ name: 'bad', messages: { en: catalog({ 'other.key': 'x' }) } }),
    ]);
    await expect(bad.loadMessages('en')).rejects.toThrow(WebModuleError);
    await expect(bad.loadMessages('en')).rejects.toThrow(/must start with "bad\."/);
  });

  test('accepts a catalog import that is the bare object', async () => {
    const bare = createShell([
      defineWebModule({
        name: 'bare',
        messages: { en: (() => Promise.resolve({ 'bare.k': 'v' })) as never },
      }),
    ]);
    expect(await bare.loadMessages('en')).toEqual({ 'bare.k': 'v' });
  });

  test('a failed load is not remembered', async () => {
    let attempts = 0;
    const flaky = createShell([
      defineWebModule({
        name: 'flaky',
        messages: {
          en: () =>
            ++attempts === 1
              ? Promise.reject(new Error('boom'))
              : Promise.resolve({ default: { 'flaky.k': 'v' } }),
        },
      }),
    ]);
    await expect(flaky.loadMessages('en')).rejects.toThrow('boom');
    expect(await flaky.loadMessages('en')).toEqual({ 'flaky.k': 'v' });
  });
});

describe('createT', () => {
  const t = createT({ 'a.hello': 'Hello, {name}!', 'a.plain': 'Plain', 'a.twice': '{n} and {n}' });

  test('returns the text, interpolating {name}', () => {
    expect(t('a.plain')).toBe('Plain');
    expect(t('a.hello', { name: 'Ada' })).toBe('Hello, Ada!');
    expect(t('a.twice', { n: 2 })).toBe('2 and 2');
  });

  test('leaves a placeholder without a value as written', () => {
    expect(t('a.hello')).toBe('Hello, {name}!');
    expect(t('a.hello', { other: 'x' })).toBe('Hello, {name}!');
  });

  test('a missing key returns the key and reports it', () => {
    const missing: string[] = [];
    const tt = createT({}, { onMissing: k => missing.push(k) });
    expect(tt('a.nope')).toBe('a.nope');
    expect(missing).toEqual(['a.nope']);
  });

  test('does not read inherited properties', () => {
    expect(t('constructor')).toBe('constructor');
    expect(t('toString')).toBe('toString');
  });

  test('values are inserted literally, not re-interpreted', () => {
    expect(t('a.hello', { name: '$& {name}' })).toBe('Hello, $& {name}!');
  });
});

describe('resolveLocale', () => {
  const supported = ['en', 'fr', 'pt-BR'];

  test('the cookie wins over the header', () => {
    expect(resolveLocale({ cookie: 'fr', acceptLanguage: 'en', supported })).toBe('fr');
  });

  test('reads the locale from a whole Cookie header', () => {
    expect(resolveLocale({ cookie: 'a=1; locale=fr; b=2', acceptLanguage: 'en', supported })).toBe(
      'fr'
    );
    expect(resolveLocale({ cookie: 'a=1', acceptLanguage: 'fr', supported })).toBe('fr');
  });

  test('an unsupported cookie falls through to Accept-Language', () => {
    expect(resolveLocale({ cookie: 'xx', acceptLanguage: 'fr;q=0.8', supported })).toBe('fr');
  });

  test('Accept-Language honours q values and order', () => {
    expect(resolveLocale({ acceptLanguage: 'de, fr;q=0.5, en;q=0.9', supported })).toBe('en');
    expect(resolveLocale({ acceptLanguage: 'fr, en', supported })).toBe('fr');
    expect(resolveLocale({ acceptLanguage: 'fr;q=0, en;q=0.1', supported })).toBe('en');
  });

  test('matches by language and case-insensitively', () => {
    expect(resolveLocale({ acceptLanguage: 'fr-CA', supported })).toBe('fr');
    expect(resolveLocale({ acceptLanguage: 'pt', supported })).toBe('pt-BR');
    expect(resolveLocale({ acceptLanguage: 'PT-br', supported })).toBe('pt-BR');
    expect(resolveLocale({ cookie: 'FR', supported })).toBe('fr');
  });

  test('defaults to en, or the first supported when en is not offered', () => {
    expect(resolveLocale({ supported })).toBe('en');
    expect(resolveLocale({ acceptLanguage: '*', supported })).toBe('en');
    expect(resolveLocale({ acceptLanguage: 'de', supported: ['fr', 'es'] })).toBe('fr');
    expect(resolveLocale({ supported: [] })).toBe('en');
  });

  test('ignores a malformed cookie', () => {
    expect(resolveLocale({ cookie: 'locale=%E0%A4%A', supported })).toBe('en');
  });
});
