'use client';
import { usePermission, useSession, useT } from '@morojs/stacks/web/react';
import { Badge } from '@stack/ui/components/badge';
import { Button } from '@stack/ui/components/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@stack/ui/components/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import { toast } from '@stack/ui/lib/toast';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { errorKey } from '../lib/errors';
import { useTenancyApi } from '../lib/use-api';
import { ConfirmDialog } from './confirm-dialog';

export type Role = 'owner' | 'admin' | 'member';

export interface MemberRow {
  userId: string;
  role: Role;
  name: string | null;
  email: string | null;
}

const display = (m: MemberRow, unknown: string): string => m.name || m.email || unknown;

/**
 * The controls a person sees depend on their permission and their role: only an owner may grant,
 * change or remove an owner. The api enforces the same rules; this only avoids offering what it
 * would refuse.
 */
export function MembersTable({
  orgId,
  orgName,
  members,
  currentUserId,
}: {
  orgId: string;
  orgName: string;
  members: MemberRow[];
  currentUserId: string;
}) {
  const t = useT();
  const api = useTenancyApi();
  const router = useRouter();
  const session = useSession();
  const canManage = usePermission('org:manage');
  const callerIsOwner = session.org?.role === 'owner';
  const [error, setError] = useState<{ userId: string; key: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();
  const unknown = t('tenancy.members.unknown');

  async function changeRole(member: MemberRow, role: Role) {
    if (role === member.role) return;
    setBusy(member.userId);
    setError(null);
    try {
      await api.updateMemberRole({ params: { id: orgId, userId: member.userId }, body: { role } });
      toast.success(
        t('tenancy.members.roleChanged', {
          name: display(member, unknown),
          role: t(`tenancy.role.${role}`),
        })
      );
      startRefresh(() => router.refresh());
    } catch (err) {
      setError({ userId: member.userId, key: errorKey(err) });
    } finally {
      setBusy(null);
    }
  }

  async function remove(member: MemberRow) {
    await api.removeMember({ params: { id: orgId, userId: member.userId } });
    toast.success(t('tenancy.members.removed', { name: display(member, unknown) }));
    startRefresh(() => router.refresh());
  }

  return (
    <div className="grid gap-3">
      <Table aria-label={t('tenancy.members.list')}>
        <TableHeader>
          <TableRow>
            <TableHead>{t('tenancy.members.name')}</TableHead>
            <TableHead>{t('tenancy.members.email')}</TableHead>
            <TableHead>{t('tenancy.members.role')}</TableHead>
            {canManage ? (
              <TableHead>
                <span className="sr-only">{t('tenancy.members.actions')}</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {members.map(member => {
            const self = member.userId === currentUserId;
            const label = display(member, unknown);
            // Owners are changed only by owners; nobody removes themself here (that is "Leave").
            const mayChange = canManage && (callerIsOwner || member.role !== 'owner');
            const roles: Role[] = callerIsOwner
              ? ['owner', 'admin', 'member']
              : ['admin', 'member'];
            return (
              <TableRow key={member.userId}>
                <TableCell>
                  <span className="font-medium">{member.name || '—'}</span>
                  {self ? (
                    <Badge variant="secondary" className="ml-2">
                      {t('tenancy.you')}
                    </Badge>
                  ) : null}
                </TableCell>
                <TableCell className="text-muted-foreground">{member.email || '—'}</TableCell>
                <TableCell>
                  {mayChange ? (
                    <Select
                      value={member.role}
                      disabled={busy === member.userId || refreshing}
                      onValueChange={value => value && changeRole(member, value as Role)}
                      items={roles.map(role => ({ value: role, label: t(`tenancy.role.${role}`) }))}
                    >
                      <SelectTrigger
                        className="w-36"
                        aria-label={t('tenancy.members.roleFor', { name: label })}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {roles.map(role => (
                          <SelectItem key={role} value={role}>
                            {t(`tenancy.role.${role}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Badge variant={member.role === 'member' ? 'secondary' : 'default'}>
                      {t(`tenancy.role.${member.role}`)}
                    </Badge>
                  )}
                  {error?.userId === member.userId ? (
                    <p role="alert" className="mt-1.5 max-w-xs text-sm text-destructive">
                      {t(error.key)}
                    </p>
                  ) : null}
                </TableCell>
                {canManage ? (
                  <TableCell className="text-right">
                    {mayChange && !self ? (
                      <ConfirmDialog
                        trigger={
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={t('tenancy.members.removeLabel', { name: label })}
                          >
                            {t('tenancy.members.remove')}
                          </Button>
                        }
                        title={t('tenancy.members.removeTitle', { name: label })}
                        description={t('tenancy.members.removeDescription', {
                          name: label,
                          org: orgName,
                        })}
                        confirmLabel={t('tenancy.members.removeConfirm')}
                        onConfirm={() => remove(member)}
                      />
                    ) : null}
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
