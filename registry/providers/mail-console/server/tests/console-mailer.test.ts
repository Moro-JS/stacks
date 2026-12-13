import { describe, expect, test } from 'vitest';
import { createConsoleMailer } from '../console-mailer.js';
import { mailerContract, type Delivery, type MailerHarness } from './mailer-contract.js';

function capture() {
  const lines: string[] = [];
  return { lines, log: { info: (message: string) => void lines.push(message) } };
}

/** Reads a delivery back out of the log, the way a developer would. */
function parse(entry: string): Delivery {
  const to = /^ {2}to: +(.*)$/m.exec(entry)![1]!;
  const subject = /^ {2}subject: +(.*)$/m.exec(entry)![1]!;
  const text = entry
    .split('\n')
    .slice(entry.split('\n').indexOf('  text:') + 1)
    .map(line => line.slice(4))
    .join('\n');
  return { to, subject, text };
}

/** The log has one line per call; a mail starts at its header line. */
function entries(lines: string[]): string[] {
  const out: string[][] = [];
  for (const line of lines) {
    if (line.startsWith('mail (')) out.push([]);
    out[out.length - 1]?.push(line);
  }
  return out.map(group => group.join('\n'));
}

function harness(): MailerHarness {
  const { lines, log } = capture();
  return {
    mailer: createConsoleMailer({ log }),
    deliveries: () => entries(lines).map(parse),
    passesHtml: false,
  };
}

mailerContract('mail-console', harness);

describe('mail-console', () => {
  test('logs the mail one readable line at a time: to, subject and text', async () => {
    const { lines, log } = capture();
    await createConsoleMailer({ log }).send({
      to: 'ada@example.com',
      subject: 'Reset your password',
      text: 'Open the link:\nhttp://localhost/reset?t=1',
    });
    expect(lines).toEqual([
      'mail (not sent, console provider)',
      '  to:      ada@example.com',
      '  subject: Reset your password',
      '  text:',
      '    Open the link:',
      '    http://localhost/reset?t=1',
    ]);
  });

  test('never prints the html', async () => {
    const { lines, log } = capture();
    await createConsoleMailer({ log }).send({
      to: 'ada@example.com',
      subject: 's',
      text: 'plain',
      html: '<h1>SECRET-MARKUP</h1>',
    });
    expect(lines.join('\n')).not.toContain('SECRET-MARKUP');
    expect(lines.join('\n')).not.toContain('<h1>');
  });
});
