import type { MailMessage } from '@morojs/stacks/kit';

// Deliberately loose: one address, no display name, no list. Real validation is the provider's
// job; this only stops obvious mistakes and header injection before a message leaves the process.
const ADDRESS = /^[^\s@,;<>()[\]"\\]+@[^\s@,;<>()[\]"\\]+\.[^\s@,;<>()[\]"\\]+$/;

export function assertValidMessage(who: string, message: MailMessage): void {
  if (!message || typeof message !== 'object') throw new TypeError(`${who}: message is required`);
  if (typeof message.to !== 'string' || !ADDRESS.test(message.to.trim())) {
    throw new Error(`${who}: "to" must be a single email address`);
  }
  if (typeof message.subject !== 'string' || message.subject.trim() === '') {
    throw new Error(`${who}: "subject" must not be empty`);
  }
  // A newline in a header value lets a caller inject further headers.
  if (/[\r\n]/.test(message.subject)) throw new Error(`${who}: "subject" must be a single line`);
  if (typeof message.text !== 'string') throw new Error(`${who}: "text" must be a string`);
  if (message.html !== undefined && typeof message.html !== 'string') {
    throw new Error(`${who}: "html" must be a string when given`);
  }
}

/** The configured sender: a plain address or `Name <address>`, on one line. */
export function assertValidFrom(who: string, key: string, from: string): void {
  const bare = /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from;
  if (/[\r\n]/.test(from) || !ADDRESS.test(bare.trim())) {
    throw new Error(`${who}: ${key} must be an email address or "Name <address>"`);
  }
}
