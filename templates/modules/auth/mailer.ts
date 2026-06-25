// Pluggable mailer for auth emails (verification + password reset). Defaults to
// console output so the module works with zero infra — in dev you'll see the
// verify/reset link printed to the terminal. In production, call `setAuthMailer`
// from your app entry to wire a real transport (SES, Resend, nodemailer, ...).
export type AuthMailer = (msg: { to: string; subject: string; text: string }) => void | Promise<void>;

let mailer: AuthMailer = msg => {
  // eslint-disable-next-line no-console
  console.log(`\n[auth:email] To: ${msg.to}\nSubject: ${msg.subject}\n${msg.text}\n`);
};

/** Swap in a real mail transport (called once at startup in production). */
export function setAuthMailer(fn: AuthMailer): void {
  mailer = fn;
}

/** Send an auth email through the configured mailer. */
export async function sendAuthEmail(msg: { to: string; subject: string; text: string }): Promise<void> {
  await mailer(msg);
}
