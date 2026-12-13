import { getT } from '@morojs/stacks/web/react';

export default async function FooterNote() {
  const t = await getT();
  return <p className="text-sm text-muted-foreground">{t('testid.footer.note')}</p>;
}
