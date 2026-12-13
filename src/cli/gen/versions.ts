import { readFileSync } from 'node:fs';

// src/cli/gen and dist/cli/gen are both three levels below the package root.
const own = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

/**
 * Fallback ranges for the packages every module package gets without declaring them. They are
 * used only when the host app's own package.json does not declare the package, and must equal
 * what templates/base declares (a unit test enforces it), so a module package never asks for a
 * different range than the app that hosts it.
 */
export const IMPLICIT_VERSIONS: Readonly<Record<string, string>> = {
  zod: own.dependencies?.zod ?? '^4.1.8',
  '@morojs/client': '^0.2.0',
  '@morojs/stacks': '^1.0.0',
  '@morojs/moro': '^1.9.5',
  'lucide-react': '^1.91.0',
  react: '^19.3.1',
  'react-dom': '^19.3.1',
  next: '^16.5.1',
  '@types/react': '^19.2.0',
  '@types/react-dom': '^19.2.0',
  '@types/node': '^24.3.1',
};
