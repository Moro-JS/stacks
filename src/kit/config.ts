// The app's own configuration of installed modules; see docs/spec/kit.md.

/** The `config.modules` shape for a map of module name to options input type. */
export type ModuleConfig<M> = {
  // A module that declares no options adds no key; one whose schema accepts `undefined`
  // (every option has a default) may be left out; any other must be given.
  [K in keyof M as [M[K]] extends [never] ? never : undefined extends M[K] ? K : never]?: M[K];
} & {
  [K in keyof M as [M[K]] extends [never] ? never : undefined extends M[K] ? never : K]: M[K];
};

/**
 * What an app passes as `config` to `createStack`. `M` is the generated `ModuleOptions` type of
 * `modules.gen.ts`, which makes a mistyped or unknown module name, or a wrong option, a compile
 * error; without it every key is accepted.
 */
export interface StackConfig<M = Record<string, unknown>> {
  modules?: ModuleConfig<M>;
}

/**
 * Identity function that type-checks the app's `stack.config.ts` against the installed
 * modules' option types:
 *
 *   export default defineStackConfig<ModuleOptions>({ modules: { billing: { plans: [...] } } });
 */
export function defineStackConfig<M = Record<string, unknown>>(
  config: StackConfig<M>
): StackConfig<M> {
  return config;
}
