import { getT } from '@morojs/stacks/web/react';
import Link from 'next/link';

export default async function BarePage() {
  const t = await getT();
  return (
    <div className="grid gap-2 p-8">
      <h1 className="text-lg font-semibold">{t('demo.bare.title')}</h1>
      <p className="text-sm text-muted-foreground">{t('demo.bare.body')}</p>
      <Link href="/items" className="text-sm underline">
        {t('demo.back.items')}
      </Link>
    </div>
  );
}
