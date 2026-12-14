import { getT } from '@morojs/stacks/web/react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@stack/ui/components/card';

// A server component: it reads text with getT(), no provider needed.
export default async function SummaryCard() {
  const t = await getT();
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('demo.dashboard.summary.title')}</CardTitle>
        <CardDescription>{t('demo.dashboard.summary.body')}</CardDescription>
      </CardHeader>
      <CardContent />
    </Card>
  );
}
