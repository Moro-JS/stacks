// Run with: npx tsx tests/integration/web-uploads/run.ts [--pm pnpm|npm]
// Creates a real SQLite project with auth, uploads and storage-local through the CLI, builds the
// Next.js app, starts api, worker and web and drives Chromium through the /files page: sign up,
// upload a PNG and a text file through the file input, see both listed, download one and compare
// bytes and file name, delete one through the confirmation dialog, refuse a type that is not
// allowed, and finish with no console errors. Ports 37300-37349, database file ws_uploadproof.
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { beginRun } from '../_lib/temp.js';
import { check, norm, register, startProject, waitUntil, type Proof } from '../_lib/web-proof.js';
import type { Pm } from '../cli-project/lib.js';

const temp = beginRun('webuploads');
const pmFlag = process.argv.indexOf('--pm');
const pm = (pmFlag >= 0 ? process.argv[pmFlag + 1] : 'pnpm') as Pm;

// A real 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TEXT = Buffer.from('Quarterly notes\nline two\n');

const outcomes: { step: string; ok: boolean; ms: number }[] = [];
let proof: Proof | undefined;
let page: Page | undefined;

async function step(id: string, name: string, fn: () => Promise<string | void>): Promise<boolean> {
  const t0 = Date.now();
  try {
    const detail = (await fn()) ?? '';
    outcomes.push({ step: `${id} ${name}`, ok: true, ms: Date.now() - t0 });
    console.log(
      `  ok   ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? ` - ${detail}` : ''}`
    );
    return true;
  } catch (err) {
    outcomes.push({ step: `${id} ${name}`, ok: false, ms: Date.now() - t0 });
    console.log(
      `  FAIL ${id} ${name}\n${String((err as Error).message).replace(/^/gm, '       ')}`
    );
    if (page) {
      const text = norm(
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(0, 1200);
      console.log(`       page text: ${text}`);
    }
    return false;
  }
}

const rows = (p: Page) => p.locator('table tbody tr');
const names = async (p: Page): Promise<string[]> =>
  (
    await rows(p).evaluateAll(trs =>
      trs.map(tr => (tr.querySelector('td, th')?.textContent ?? '').trim())
    )
  ).sort();

try {
  let ok = await step(
    '1',
    'create, install, migrate, next build, start api, worker and web',
    async () => {
      proof = await startProject({
        name: 'uploadproof',
        modules: ['auth', 'uploads', 'storage-local'],
        pm,
        parent: temp.dir('proj'),
        basePort: 37300,
        log: l => console.log(`       ${l}`),
      });
    }
  );
  if (!ok || !proof) throw new Error('setup failed');
  const p = proof;
  // Step 5 sends a file whose contents do not match its type: the server's 415 is the expected answer.
  page = await p.newPage(
    'files',
    (status, url) => status === 415 && url.includes('/api/uploads/files')
  );

  ok = await step('2', 'sign up; /files is in the navigation and opens empty', async () => {
    await register(page!, 'Una Uploader', `una-${Date.now()}@example.test`);
    await page!.locator('a[href="/files"]:visible').first().click();
    await page!.waitForURL(u => u.pathname === '/files');
    check((await page!.locator('h1').innerText()) === 'Files', 'the h1 is not "Files"');
    const body = norm(await page!.locator('body').innerText());
    check(body.includes('No files yet'), `no empty state: ${body.slice(0, 500)}`);
    check(body.includes('Files can be up to'), 'the limits line is missing');
    check(body.includes('Accepted:'), 'the accepted types are not listed');
  });

  ok &&= await step(
    '3',
    'upload a PNG and a text file through the file input; both are listed',
    async () => {
      const input = page!.getByTestId('upload-input');
      await input.setInputFiles([
        { name: 'photo.png', mimeType: 'image/png', buffer: PNG },
        { name: 'notes.txt', mimeType: 'text/plain', buffer: TEXT },
      ]);
      await waitUntil('both files in the list', async () => (await rows(page!).count()) === 2);
      const listed = await names(page!);
      check(
        JSON.stringify(listed) === JSON.stringify(['notes.txt', 'photo.png']),
        `listed: ${JSON.stringify(listed)}`
      );
      const body = norm(await page!.locator('body').innerText());
      check(
        /text\/plain|text/i.test(body) && body.includes('image/png'),
        'the types are not shown'
      );
      // The bytes really are in storage-local's folder, under generated keys.
      const dir = join(p.root, 'data/storage/objects/uploads');
      const keys = existsSync(dir) ? await readdir(dir) : [];
      check(keys.length === 2 && keys.every(k => !/photo|notes/.test(k)), `stored keys: ${keys}`);
    }
  );

  ok &&= await step(
    '4',
    'download the PNG: the bytes match and the file keeps its name',
    async () => {
      const [download] = await Promise.all([
        page!.waitForEvent('download', { timeout: 20_000 }),
        page!.getByRole('button', { name: 'Download photo.png' }).click(),
      ]);
      check(
        download.suggestedFilename() === 'photo.png',
        `saved as "${download.suggestedFilename()}"`
      );
      const path = await download.path();
      const got = await readFile(path);
      check(got.equals(PNG), `downloaded ${got.length} bytes, uploaded ${PNG.length}`);
      const [textDownload] = await Promise.all([
        page!.waitForEvent('download', { timeout: 20_000 }),
        page!.getByRole('button', { name: 'Download notes.txt' }).click(),
      ]);
      check(
        textDownload.suggestedFilename() === 'notes.txt',
        `saved as "${textDownload.suggestedFilename()}"`
      );
      check((await readFile(await textDownload.path())).equals(TEXT), 'the text file differs');
    }
  );

  ok &&= await step(
    '5',
    "a type that is not allowed is refused with the page's message",
    async () => {
      await page!.getByTestId('upload-input').setInputFiles({
        name: 'tool.exe',
        mimeType: 'application/x-msdownload',
        buffer: Buffer.from('MZ not really'),
      });
      await waitUntil('the refusal', async () =>
        norm(await page!.locator('body').innerText()).includes('This type of file is not accepted.')
      );
      check((await rows(page!).count()) === 2, 'a refused file appeared in the list');
      // A file whose contents do not match its declared type is refused by the server.
      await page!.getByTestId('upload-input').setInputFiles({
        name: 'fake.png',
        mimeType: 'image/png',
        buffer: Buffer.from('this is plain text, not a png'),
      });
      await waitUntil('the server refusal', async () =>
        norm(await page!.locator('body').innerText()).includes(
          'The contents do not match the file type'
        )
      );
      check((await rows(page!).count()) === 2, 'a mismatched file appeared in the list');
    }
  );

  ok &&= await step('6', 'delete the text file through the confirmation dialog', async () => {
    await page!.getByRole('button', { name: 'Delete notes.txt' }).click();
    const dialog = page!.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });
    const text = norm(await dialog.innerText());
    check(text.includes('Delete this file?') && text.includes('notes.txt'), `dialog: ${text}`);
    // Keeping the file closes the dialog and changes nothing.
    await dialog.getByRole('button', { name: 'Keep file' }).click();
    await dialog.waitFor({ state: 'hidden' });
    check((await rows(page!).count()) === 2, 'Keep file removed something');
    await page!.getByRole('button', { name: 'Delete notes.txt' }).click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Delete file' }).click();
    await waitUntil('the row to go', async () => (await rows(page!).count()) === 1);
    check(
      JSON.stringify(await names(page!)) === JSON.stringify(['photo.png']),
      'the wrong file is left'
    );
    // The object is gone from disk too, not only the row.
    const dir = join(p.root, 'data/storage/objects/uploads');
    await waitUntil('the object to leave storage', async () => (await readdir(dir)).length === 1);
    // And it stays gone after a reload.
    await page!.reload({ waitUntil: 'networkidle' });
    check((await rows(page!).count()) === 1, 'the deleted file came back after a reload');
  });

  ok &&= await step(
    '7',
    'every control has a name; one h1; no raw message keys; no console errors',
    async () => {
      const h1 = await page!.locator('h1').count();
      check(h1 === 1, `${h1} h1 elements`);
      const unnamed = await page!.evaluate(() =>
        [...document.querySelectorAll('button, a[href], input, select, textarea')]
          .filter(el => !(el as HTMLElement).closest('[hidden], [aria-hidden=true]'))
          .filter(el => {
            const h = el as HTMLElement;
            return !(
              h.getAttribute('aria-label') ||
              h.getAttribute('aria-labelledby') ||
              (h as HTMLInputElement).labels?.length ||
              h.textContent?.trim()
            );
          })
          .map(el => (el as HTMLElement).outerHTML.slice(0, 100))
      );
      check(unnamed.length === 0, `unnamed controls:\n${unnamed.join('\n')}`);
      const raw = /\buploads\.[a-z]+\.[A-Za-z_]+/.exec(await page!.locator('body').innerText());
      check(!raw, `raw message key "${raw?.[0]}"`);
      check(p.problems.length === 0, `${p.problems.length} problems:\n${p.problems.join('\n')}`);
      return 'console clean';
    }
  );
} catch (err) {
  console.log(`  FAIL unexpected: ${(err as Error).stack}`);
  outcomes.push({ step: 'run', ok: false, ms: 0 });
} finally {
  await proof?.stop();
}

console.log('\nSummary');
for (const o of outcomes)
  console.log(`  ${o.ok ? 'ok  ' : 'FAIL'} ${o.step} ${(o.ms / 1000).toFixed(1)}s`);
const failed = outcomes.some(o => !o.ok);
await temp.finish(failed);
process.exit(failed ? 1 : 0);
