'use client';
import { useSession, useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { Notice } from '@stack/ui/components/notice';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@stack/ui/components/select';
import { toast } from '@stack/ui/lib/toast';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';
import { errorKey } from '../lib/errors';
import { useTenancyApi } from '../lib/use-api';
import type { Role } from './members-table';

/** `orgId` is the organization the request is for, passed down from the session. */
export function InviteForm({ orgId }: { orgId: string }) {
  const t = useT();
  const api = useTenancyApi();
  const router = useRouter();
  const session = useSession();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const busy = saving || refreshing;
  // Only an owner may hand out the owner role.
  const roles: Role[] =
    session.org?.role === 'owner' ? ['member', 'admin', 'owner'] : ['member', 'admin'];

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const invite = await api.createInvite({ params: { id: orgId }, body: { email, role } });
      setEmail('');
      setRole('member');
      toast.success(t('tenancy.invites.new.done', { email: invite.email }));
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
      <FormField label={t('tenancy.invites.new.email')} required>
        {field => (
          <Input
            {...field}
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            maxLength={255}
            required
            autoComplete="off"
          />
        )}
      </FormField>
      <FormField label={t('tenancy.invites.new.role')}>
        {field => (
          <Select
            value={role}
            onValueChange={value => setRole((value ?? role) as Role)}
            items={roles.map(r => ({ value: r, label: t(`tenancy.role.${r}`) }))}
          >
            <SelectTrigger className="w-full" {...field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roles.map(r => (
                <SelectItem key={r} value={r}>
                  {t(`tenancy.role.${r}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
      <div>
        <Button type="submit" disabled={busy || email.trim() === ''}>
          {busy ? t('tenancy.invites.new.pending') : t('tenancy.invites.new.submit')}
        </Button>
      </div>
    </form>
  );
}
