import { WebModuleError } from './module.js';
import type {
  Messages,
  MessagesModule,
  ResolvedFill,
  ResolvedNavItem,
  ResolvedSettingsPanel,
  SettingsGroups,
  Shell,
  ShellSession,
  WebModule,
} from './types.js';

const DEFAULT_ORDER = 100;

function byOrder<T extends { order?: number; module: string; id: string }>(a: T, b: T): number {
  return (
    (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER) ||
    (a.module < b.module ? -1 : a.module > b.module ? 1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Whether `session` may see something that asks for `permission`. */
export function hasPermission(session: ShellSession, permission: string | undefined): boolean {
  if (permission === undefined) return true;
  return session.permissions.includes('*') || session.permissions.includes(permission);
}

function pick<T extends { permission?: string }>(items: T[], session: ShellSession): T[] {
  return items.filter(i => hasPermission(session, i.permission));
}

async function loadCatalog(module: WebModule, locale: string): Promise<Messages | undefined> {
  const load = module.messages[locale];
  if (!load) return undefined;
  const loaded = (await load()) as MessagesModule | Messages;
  const catalog = ((loaded as MessagesModule).default ?? loaded) as Messages;
  for (const key of Object.keys(catalog)) {
    if (!key.startsWith(`${module.name}.`)) {
      throw new WebModuleError(
        `module "${module.name}" messages.${locale}: key "${key}" must start with "${module.name}."`
      );
    }
  }
  return catalog;
}

/** Combines the installed modules' web definitions into the shell's pure lookups. */
export function createShell(modules: readonly WebModule[]): Shell {
  const names = new Set<string>();
  for (const m of modules) {
    if (names.has(m.name)) throw new WebModuleError(`module "${m.name}" is registered twice`);
    names.add(m.name);
  }
  const declaring = modules.filter(m => m.signInPath !== undefined);
  if (declaring.length > 1) {
    throw new WebModuleError(
      `modules ${declaring.map(m => `"${m.name}"`).join(' and ')} both declare a signInPath; only the identity module should`
    );
  }
  const signIn = declaring[0]?.signInPath;

  const allNav: ResolvedNavItem[] = modules.flatMap(m =>
    m.nav.map(i => ({ ...i, module: m.name }))
  );
  const allSettings = modules.flatMap(m => m.settings.map(p => ({ ...p, module: m.name })));
  const allFills: ResolvedFill[] = modules.flatMap(m =>
    m.fills.map(f => ({ ...f, module: m.name }))
  );

  const nav = (session: ShellSession): ResolvedNavItem[] => pick(allNav, session).sort(byOrder);

  const settings = (session: ShellSession): SettingsGroups => {
    const visible = pick(allSettings, session).sort(byOrder);
    // `auto` follows the request: the organization's group when there is one, else personal.
    const groupOf = (p: (typeof visible)[number]): 'user' | 'org' =>
      p.scope === 'auto' ? (session.org ? 'org' : 'user') : p.scope;
    const resolved = visible.map((p): ResolvedSettingsPanel => ({ ...p, scope: groupOf(p) }));
    return {
      user: resolved.filter(p => p.scope === 'user'),
      // Organization panels mean nothing without an organization in the request.
      org: session.org ? resolved.filter(p => p.scope === 'org') : [],
    };
  };

  const fills = (slot: string, session: ShellSession): ResolvedFill[] =>
    pick(
      allFills.filter(f => f.slot === slot),
      session
    ).sort(byOrder);

  const catalogs = new Map<string, Promise<Messages | undefined>>();
  const catalogFor = (module: WebModule, locale: string): Promise<Messages | undefined> => {
    const key = `${module.name}\0${locale}`;
    let p = catalogs.get(key);
    if (!p) {
      p = loadCatalog(module, locale);
      // A failed import must not be remembered, or one transient error would stick.
      p.catch(() => catalogs.delete(key));
      catalogs.set(key, p);
    }
    return p;
  };

  const loadMessages = async (locale: string, overrides: Messages = {}): Promise<Messages> => {
    const merged: Messages = {};
    for (const module of modules) {
      const base = locale === 'en' ? undefined : await catalogFor(module, 'en');
      Object.assign(merged, base, await catalogFor(module, locale));
    }
    return Object.assign(merged, overrides);
  };

  const visibleMessages = (messages: Messages, session: ShellSession): Messages => {
    const hidden = new Set<string>();
    const shown = new Set<string>();
    for (const item of [...allNav, ...allSettings]) {
      (hasPermission(session, item.permission) ? shown : hidden).add(item.label);
    }
    const out: Messages = {};
    for (const [key, text] of Object.entries(messages)) {
      if (hidden.has(key) && !shown.has(key)) continue;
      out[key] = text;
    }
    return out;
  };

  return {
    modules,
    nav,
    settings,
    fills,
    signInPath: () => signIn,
    loadMessages,
    visibleMessages,
  };
}
