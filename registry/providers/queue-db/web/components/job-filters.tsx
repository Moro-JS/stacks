'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@stack/ui/components/select';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { JOBS_PATH, JOB_STATUSES } from './constants';

const ALL = 'all';

export function JobFilters({ status, name }: { status?: string; name?: string }) {
  const t = useT();
  const router = useRouter();
  const [statusValue, setStatus] = useState(status ?? ALL);
  const [nameValue, setName] = useState(name ?? '');

  return (
    <form
      role="search"
      method="get"
      action={JOBS_PATH}
      aria-label={t('queue-db.filters.label')}
      className="flex flex-wrap items-end gap-3"
      onSubmit={e => {
        e.preventDefault();
        const params = new URLSearchParams();
        if (statusValue !== ALL) params.set('status', statusValue);
        if (nameValue.trim() !== '') params.set('name', nameValue.trim());
        const query = params.toString();
        // A client-side navigation: the filters live in the URL, so they can be shared and the back button works.
        router.push(query ? `${JOBS_PATH}?${query}` : JOBS_PATH);
      }}
    >
      <FormField label={t('queue-db.filters.status')} className="w-44">
        {field => (
          <Select
            name="status"
            value={statusValue}
            onValueChange={value => setStatus(value ?? ALL)}
            items={[
              { value: ALL, label: t('queue-db.filters.statusAll') },
              ...JOB_STATUSES.map(s => ({ value: s, label: t(`queue-db.status.${s}`) })),
            ]}
          >
            <SelectTrigger className="w-full" {...field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('queue-db.filters.statusAll')}</SelectItem>
              {JOB_STATUSES.map(s => (
                <SelectItem key={s} value={s}>
                  {t(`queue-db.status.${s}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
      <FormField label={t('queue-db.filters.name')} className="w-64">
        {field => (
          <Input
            {...field}
            name="name"
            value={nameValue}
            maxLength={128}
            placeholder={t('queue-db.filters.namePlaceholder')}
            onChange={e => setName(e.target.value)}
          />
        )}
      </FormField>
      <Button type="submit">{t('queue-db.filters.apply')}</Button>
    </form>
  );
}
