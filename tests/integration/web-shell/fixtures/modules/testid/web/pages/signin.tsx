import { getT } from '@morojs/stacks/web/react';

export default async function SignInPage() {
  const t = await getT();
  return (
    <div className="grid gap-2 text-center">
      <h1 className="text-lg font-semibold">{t('testid.signin.title')}</h1>
      <p className="text-sm text-muted-foreground">{t('testid.signin.body')}</p>
    </div>
  );
}
