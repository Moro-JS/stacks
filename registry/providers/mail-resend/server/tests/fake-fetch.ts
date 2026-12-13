// A fetch stand-in that records requests and answers from a queue of canned replies.
interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** The decoded body, shaped as a delivery for the mailer contract. */
  body: { to: string; subject: string; text: string; html?: string };
  raw: any;
}

export function fakeFetch() {
  const requests: Recorded[] = [];
  const replies: { status: number; body: unknown }[] = [];
  let failure: Error | null = null;

  const fetch = async (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string }
  ) => {
    if (failure) {
      const error = failure;
      failure = null;
      throw error;
    }
    const raw = JSON.parse(init.body);
    requests.push({
      url,
      method: init.method,
      headers: init.headers,
      raw,
      body: { to: raw.to[0], subject: raw.subject, text: raw.text, html: raw.html },
    });
    const reply = replies.shift() ?? { status: 200, body: { id: 'email_1' } };
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: async () => (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
    };
  };

  return {
    fetch,
    requests,
    respondNext: (status: number, body: unknown) => replies.push({ status, body }),
    failNext: (error: Error) => {
      failure = error;
    },
  };
}
