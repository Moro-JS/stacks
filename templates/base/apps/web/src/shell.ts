import { createShell } from '@morojs/stacks/web';
import { modules } from './modules.gen';

/** The installed modules' navigation, settings, slot fills and text. Safe to import anywhere. */
export const shell = createShell(modules);
