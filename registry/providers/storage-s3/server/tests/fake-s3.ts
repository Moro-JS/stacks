// An in-process HTTP server that answers like a path-style S3 for PUT, GET and DELETE, records every
// request, and checks SigV4 signatures with its own implementation written from the AWS
// specification. It proves the module sends well-formed, self-consistent requests; it does NOT
// prove that a real S3 service accepts them.
import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Recorded {
  method: string;
  /** The request target exactly as received, path and query. */
  target: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  bodyLength: number;
  signatureValid: boolean;
}

export interface FakeS3 {
  url: string;
  requests: Recorded[];
  objects: Map<string, { body: Buffer; contentType: string }>;
  close(): Promise<void>;
}

const hmac = (key: Buffer | string, data: string) =>
  createHmac('sha256', key).update(data).digest();
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function verify(
  method: string,
  path: string,
  query: URLSearchParams,
  headers: IncomingHttpHeaders,
  secret: string
): boolean {
  const presigned = query.has('X-Amz-Signature');
  const auth = presigned
    ? {
        credential: query.get('X-Amz-Credential') ?? '',
        signedHeaders: query.get('X-Amz-SignedHeaders') ?? '',
        signature: query.get('X-Amz-Signature') ?? '',
        date: query.get('X-Amz-Date') ?? '',
      }
    : (() => {
        const m =
          /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
            String(headers.authorization)
          );
        return {
          credential: m?.[1] ?? '',
          signedHeaders: m?.[2] ?? '',
          signature: m?.[3] ?? '',
          date: String(headers['x-amz-date'] ?? ''),
        };
      })();
  const [, day, region, service] = auth.credential.split('/');
  if (!day || !region || !service) return false;
  const canonicalQuery = [...query.entries()]
    .filter(([k]) => k !== 'X-Amz-Signature')
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const names = auth.signedHeaders.split(';');
  const canonicalHeaders = names
    .map(
      n =>
        `${n}:${String(headers[n] ?? '')
          .trim()
          .replace(/\s+/g, ' ')}\n`
    )
    .join('');
  const payload = presigned ? 'UNSIGNED-PAYLOAD' : String(headers['x-amz-content-sha256']);
  const canonical = [
    method,
    path,
    canonicalQuery,
    canonicalHeaders,
    auth.signedHeaders,
    payload,
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', auth.date, scope, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), service), 'aws4_request');
  return createHmac('sha256', key).update(toSign).digest('hex') === auth.signature;
}

export async function startFakeS3(options: {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}): Promise<FakeS3> {
  const requests: Recorded[] = [];
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const xml = (code: string) =>
    `<?xml version="1.0"?><Error><Code>${code}</Code><Message>x</Message></Error>`;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url!, 'http://x');
      const signatureValid = verify(
        req.method!,
        url.pathname,
        url.searchParams,
        req.headers,
        options.secretAccessKey
      );
      requests.push({
        method: req.method!,
        target: req.url!,
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        bodyLength: body.length,
        signatureValid,
      });
      const reply = (status: number, type: string, data: Buffer | string = '') => {
        res.writeHead(status, { 'content-type': type });
        res.end(data);
      };
      if (!signatureValid) return reply(403, 'application/xml', xml('SignatureDoesNotMatch'));
      if (url.searchParams.has('X-Amz-Signature')) {
        // Presigned: the expiry is checked against the signing date.
        const date = url.searchParams.get('X-Amz-Date')!;
        const start = Date.parse(
          date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')
        );
        if (Date.now() > start + Number(url.searchParams.get('X-Amz-Expires')) * 1000) {
          return reply(403, 'application/xml', xml('ExpiredToken'));
        }
      }
      const prefix = `/${options.bucket}/`;
      if (!url.pathname.startsWith(prefix))
        return reply(404, 'application/xml', xml('NoSuchBucket'));
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      if (key === 'boom') return reply(500, 'application/xml', xml('InternalError'));
      if (key === 'denied') return reply(403, 'application/xml', xml('AccessDenied'));
      if (req.method === 'PUT') {
        if (sha(body) !== req.headers['x-amz-content-sha256'])
          return reply(400, 'application/xml', xml('XAmzContentSHA256Mismatch'));
        objects.set(key, { body, contentType: String(req.headers['content-type']) });
        return reply(200, 'text/plain');
      }
      if (req.method === 'GET') {
        const found = objects.get(key);
        if (!found) return reply(404, 'application/xml', xml('NoSuchKey'));
        // Like S3: a signed response-content-disposition becomes the response header.
        const disposition = url.searchParams.get('response-content-disposition');
        res.writeHead(200, {
          'content-type': found.contentType,
          ...(disposition ? { 'content-disposition': disposition } : {}),
        });
        return void res.end(found.body);
      }
      if (req.method === 'DELETE') {
        // S3 answers 204 whether or not the key existed.
        objects.delete(key);
        return reply(204, 'text/plain');
      }
      reply(405, 'application/xml', xml('MethodNotAllowed'));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    objects,
    close: () => new Promise<void>(r => server.close(() => r())),
  };
}
