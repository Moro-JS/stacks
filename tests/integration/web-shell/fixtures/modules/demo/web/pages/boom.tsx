import { getT } from '@morojs/stacks/web/react';

// Fails during the server render, to reach the error boundary of the app layout.
export default async function BoomPage(): Promise<never> {
  const t = await getT();
  throw new Error(t('demo.boom.message'));
}
