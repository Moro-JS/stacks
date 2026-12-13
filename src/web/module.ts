import type {
  FillLoader,
  NavItem,
  SettingsPanel,
  SlotFill,
  WebModule,
  WebModuleDefinition,
} from './types.js';

const MODULE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ITEM_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MESSAGE_KEY = /^[a-z][a-z0-9-]*(\.[A-Za-z0-9_-]+)+$/;
const SLOT_NAME = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;
const PERMISSION = /^[a-z0-9-]+:[a-z0-9-]+$/;
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** Thrown for a malformed module definition; the message names the module and the field. */
export class WebModuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebModuleError';
  }
}

function isPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//');
}

/** A permission is a `resource:action` name, or `'*'`, which no item declares but a caller holds. */
function checkPermission(where: string, permission: unknown): void {
  if (permission === undefined) return;
  if (typeof permission !== 'string' || !PERMISSION.test(permission)) {
    throw new WebModuleError(
      `${where}: permission ${JSON.stringify(permission)} must look like "resource:action"`
    );
  }
}

function checkOrder(where: string, order: unknown): void {
  if (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order))) {
    throw new WebModuleError(`${where}: order must be a finite number`);
  }
}

function checkLabel(owner: string, where: string, label: unknown): void {
  if (typeof label !== 'string' || !MESSAGE_KEY.test(label)) {
    throw new WebModuleError(
      `${where}: label ${JSON.stringify(label)} must be a message key such as "${owner}.nav.home"`
    );
  }
  if (!label.startsWith(`${owner}.`)) {
    throw new WebModuleError(`${where}: label "${label}" must start with "${owner}."`);
  }
}

function checkUnique(where: string, ids: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new WebModuleError(`${where}: id "${id}" is declared twice`);
    seen.add(id);
  }
}

function checkId(where: string, id: unknown): void {
  if (typeof id !== 'string' || !ITEM_ID.test(id)) {
    throw new WebModuleError(`${where}: id ${JSON.stringify(id)} must be kebab-case`);
  }
}

function checkNav(owner: string, items: NavItem[]): void {
  items.forEach((item, i) => {
    const where = `module "${owner}" nav[${i}]`;
    checkId(where, item.id);
    checkLabel(owner, where, item.label);
    if (!isPath(item.href)) throw new WebModuleError(`${where}: href must start with "/"`);
    if (item.icon !== undefined && typeof item.icon !== 'string') {
      throw new WebModuleError(`${where}: icon must be a string`);
    }
    checkOrder(where, item.order);
    checkPermission(where, item.permission);
  });
  checkUnique(
    `module "${owner}" nav`,
    items.map(i => i.id)
  );
}

function checkSettings(owner: string, panels: SettingsPanel[]): void {
  panels.forEach((panel, i) => {
    const where = `module "${owner}" settings[${i}]`;
    checkId(where, panel.id);
    checkLabel(owner, where, panel.label);
    if (!isPath(panel.href)) throw new WebModuleError(`${where}: href must start with "/"`);
    if (panel.scope !== 'user' && panel.scope !== 'org' && panel.scope !== 'auto') {
      throw new WebModuleError(`${where}: scope must be "user", "org" or "auto"`);
    }
    checkOrder(where, panel.order);
    checkPermission(where, panel.permission);
  });
  checkUnique(
    `module "${owner}" settings`,
    panels.map(p => p.id)
  );
}

function checkFills(owner: string, fills: SlotFill[]): void {
  fills.forEach((fill, i) => {
    const where = `module "${owner}" fills[${i}]`;
    if (typeof fill.slot !== 'string' || !SLOT_NAME.test(fill.slot)) {
      throw new WebModuleError(
        `${where}: slot ${JSON.stringify(fill.slot)} must look like "shell.header" or "<module>.<name>"`
      );
    }
    checkId(where, fill.id);
    if (typeof fill.component !== 'function') {
      throw new WebModuleError(`${where}: component must be a lazy import, () => import('./x')`);
    }
    checkOrder(where, fill.order);
    checkPermission(where, fill.permission);
  });
  checkUnique(
    `module "${owner}" fills`,
    fills.map(f => `${f.slot}/${f.id}`)
  );
}

/** Validates a module's web definition and returns it frozen. Call it from `web/register.ts`. */
export function defineWebModule(definition: WebModuleDefinition): WebModule {
  if (definition === null || typeof definition !== 'object') {
    throw new WebModuleError('defineWebModule needs a definition object');
  }
  const { name } = definition;
  if (typeof name !== 'string' || !MODULE_NAME.test(name)) {
    throw new WebModuleError(`module name ${JSON.stringify(name)} must be kebab-case`);
  }
  const nav = definition.nav ?? [];
  const settings = definition.settings ?? [];
  const fills = definition.fills ?? [];
  const messages = definition.messages ?? {};
  for (const [field, value] of [
    ['nav', nav],
    ['settings', settings],
    ['fills', fills],
  ] as const) {
    if (!Array.isArray(value))
      throw new WebModuleError(`module "${name}": ${field} must be an array`);
  }
  checkNav(name, nav);
  checkSettings(name, settings);
  checkFills(name, fills);
  for (const [locale, load] of Object.entries(messages)) {
    if (!LOCALE.test(locale)) {
      throw new WebModuleError(
        `module "${name}" messages: "${locale}" is not a locale such as "en"`
      );
    }
    if (typeof load !== 'function') {
      throw new WebModuleError(
        `module "${name}" messages.${locale} must be a lazy import, () => import('./messages/${locale}.json')`
      );
    }
  }
  if (definition.signInPath !== undefined && !isPath(definition.signInPath)) {
    throw new WebModuleError(`module "${name}": signInPath must start with "/"`);
  }
  const module: WebModule = {
    name,
    nav: Object.freeze(nav.map(i => Object.freeze({ ...i }))),
    settings: Object.freeze(settings.map(p => Object.freeze({ ...p }))),
    fills: Object.freeze(fills.map(f => Object.freeze({ ...f }))),
    messages: Object.freeze({ ...messages }),
    ...(definition.signInPath !== undefined ? { signInPath: definition.signInPath } : {}),
  };
  return Object.freeze(module);
}

export type { FillLoader };
