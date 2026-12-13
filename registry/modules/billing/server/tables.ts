import { table, t } from '@morojs/stacks/kit';

// The subject is an organisation when the tenant capability is installed, otherwise a user. Both
// are ids owned by other modules, so neither has a foreign key.
const SUBJECT_KINDS = ['org', 'user'] as const;

export const subscriptions = table(
  'billing_subscriptions',
  {
    id: t.id(),
    subjectKind: t.enum([...SUBJECT_KINDS]),
    subjectId: t.ref(),
    plan: t.string(64),
    status: t.enum(['active', 'trialing', 'past_due', 'canceled', 'incomplete']),
    provider: t.enum(['mock', 'stripe']),
    providerCustomerId: t.token(64).nullable(),
    providerSubscriptionId: t.token(64).nullable().unique(),
    currentPeriodEnd: t.timestamp().nullable(),
    cancelAtPeriodEnd: t.bool().default(false),
    // When the newest provider event applied to this row was created; older ones are stale.
    lastEventAt: t.timestamp().nullable(),
    createdAt: t.createdAt(),
    updatedAt: t.updatedAt(),
  },
  { uniques: [['subjectKind', 'subjectId']] }
);

export const invoices = table(
  'billing_invoices',
  {
    id: t.id(),
    subjectKind: t.enum([...SUBJECT_KINDS]),
    subjectId: t.ref(),
    amount: t.int(),
    currency: t.string(3),
    status: t.enum(['paid', 'open', 'void']),
    providerInvoiceId: t.token(64).nullable().unique(),
    hostedUrl: t.text().nullable(),
    issuedAt: t.timestamp(),
    // When the newest provider event applied to this invoice was created; older ones are stale.
    lastEventAt: t.timestamp().nullable(),
    createdAt: t.createdAt(),
  },
  { indexes: [['subjectKind', 'subjectId']] }
);

export const webhookEvents = table('billing_webhook_events', {
  id: t.id(),
  providerEventId: t.token(64).unique(),
  type: t.string(64),
  payload: t.json(),
  processedAt: t.timestamp().nullable(),
  createdAt: t.createdAt(),
});
