import type { MailMessage, MailerCapability } from '@morojs/stacks/kit';
import { assertValidFrom, assertValidMessage } from './validate.js';

const WHO = 'mail-resend';
const ENDPOINT = 'https://api.resend.com/emails';

type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface ResendOptions {
  apiKey: string;
  from: string;
  /** Defaults to the global fetch. */
  fetch?: FetchLike;
  endpoint?: string;
  /** Per request; default 10 seconds, so a stalled API cannot hold a job forever. */
  timeoutMs?: number;
}

export function createResendMailer(options: ResendOptions): MailerCapability {
  if (!options.apiKey) throw new Error(`${WHO}: RESEND_API_KEY must not be empty`);
  assertValidFrom(WHO, 'MAIL_FROM', options.from);
  const doFetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const endpoint = options.endpoint ?? ENDPOINT;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const redact = (text: string): string => text.split(options.apiKey).join('***');

  return {
    async send(message: MailMessage) {
      assertValidMessage(WHO, message);
      const body = {
        from: options.from,
        to: [message.to.trim()],
        subject: message.subject,
        text: message.text,
        ...(message.html !== undefined ? { html: message.html } : {}),
      };
      let response: Awaited<ReturnType<FetchLike>>;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${WHO}: request failed: ${redact(reason)}`);
      }
      if (response.status >= 200 && response.status < 300) return;

      // Resend answers errors as { name, message, statusCode }.
      let name = 'unknown_error';
      let detail = '';
      try {
        const parsed = JSON.parse(await response.text()) as { name?: unknown; message?: unknown };
        if (typeof parsed.name === 'string') name = parsed.name;
        if (typeof parsed.message === 'string') detail = `: ${parsed.message}`;
      } catch {
        // A non-JSON error page: the status alone is what we can report.
      }
      throw new Error(`${WHO}: Resend responded ${response.status} (${name})${redact(detail)}`);
    },
  };
}
