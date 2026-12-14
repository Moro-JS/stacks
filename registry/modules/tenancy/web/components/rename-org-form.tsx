'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { Notice } from '@stack/ui/components/notice';
import { toast } from '@stack/ui/lib/toast';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';
import { errorKey } from '../lib/errors';
import { useTenancyApi } from '../lib/use-api';

/** `orgId` is the organization the request is for, passed down from the session. */
export function RenameOrgForm({ orgId, name: current }: { orgId: string; name: string }) {
  const t = useT();
  const api = useTenancyApi();
  const router = useRouter();
  const [name, setName] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const busy = saving || refreshing;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const org = await api.updateOrg({ params: { id: orgId }, body: { name } });
      setName(org.name);
      toast.success(t('tenancy.organisation.saved'));
      startRefresh(() => router.refresh());
    } catch (err) {
      setError(errorKey(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid max-w-md gap-4">
      {error ? <Notice variant="destructive">{t(error)}</Notice> : null}
      <FormField label={t('tenancy.organisation.name')} required>
        {field => (
          <Input
            {...field}
            value={name}
            onChange={e => setName(e.target.value)}
            maxLength={120}
            required
            autoComplete="off"
          />
        )}
      </FormField>
      <div>
        <Button type="submit" disabled={busy || name.trim() === '' || name.trim() === current}>
          {busy ? t('tenancy.organisation.saving') : t('tenancy.organisation.save')}
        </Button>
      </div>
    </form>
  );
}
