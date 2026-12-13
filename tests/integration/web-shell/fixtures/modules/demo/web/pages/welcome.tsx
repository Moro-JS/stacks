import { getT } from '@morojs/stacks/web/react';
import Link from 'next/link';

export default async function WelcomePage() {
  const t = await getT();
  return (
    <div className="grid gap-2 text-center">
      <h1 className="text-lg font-semibold">{t('demo.welcome.title')}</h1>
      <p className="text-sm text-muted-foreground">{t('demo.welcome.body')}</p>
      <Link href="/items" className="text-sm underline">
        {t('demo.back.items')}
      </Link>
    </div>
  );
}
