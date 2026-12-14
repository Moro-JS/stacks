import { createServerClient } from '@morojs/client/http';
import { Slot, getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { EmptyState } from '@stack/ui/components/empty-state';
import { PageHeader } from '@stack/ui/components/page-header';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import { contract } from '@modules/demo-contract';
import Link from 'next/link';
import { RefreshButton } from '../components/refresh-button';

export default async function ItemsPage() {
  const [t, session] = [await getT(), await getSession()];
  const api = createServerClient({ demo: contract }, await serverClientOptions());
  const items = await api.demo.listItems();
  return (
    <>
      <PageHeader title={t('demo.items.title')} description={t('demo.items.description')} />
      {items.length === 0 ? (
        <EmptyState title={t('demo.items.empty')} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('demo.items.column')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map(item => (
              <TableRow key={item.id}>
                <TableCell>{item.title}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <section className="mt-6 grid gap-3" aria-label={t('demo.tour.title')}>
        <p data-testid="whoami">
          {t('demo.tour.whoami', { name: session.user?.name || session.user?.email || '-' })}
        </p>
        <RefreshButton />
        <ul className="grid gap-1 text-sm underline">
          <li>
            <Link href="/welcome">{t('demo.tour.welcome')}</Link>
          </li>
          <li>
            <Link href="/bare-page">{t('demo.tour.bare')}</Link>
          </li>
          <li>
            <Link href="/boom">{t('demo.tour.boom')}</Link>
          </li>
          <li>
            <Link href="/no-such-page" prefetch={false}>
              {t('demo.tour.missing')}
            </Link>
          </li>
        </ul>
      </section>
      <div className="mt-6">
        <Slot name="demo.items-footer" />
      </div>
    </>
  );
}
