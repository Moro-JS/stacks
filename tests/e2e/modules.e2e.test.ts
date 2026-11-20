// Per-module integration test: every addable module must boot from its template
// source and serve. Each module boots in its own fresh Node process (via tsx, so it
// can import the .ts templates directly), mirroring `add <module>` into a real app.
import { describe, test, expect } from '@jest/globals';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { addModule } from '../../src/cli/add.js';
import { MODULE_NAMES } from '../../src/cli/modules.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const runner = resolve(packageRoot, 'tests', 'e2e', 'boot-modules.mjs');

function bootModule(name: string): { code: number; output: string } {
  try {
    const output = execFileSync('node', ['--import', 'tsx', runner, name], {
      cwd: packageRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { code: 0, output };
  } catch (err: any) {
    return { code: err.status ?? 1, output: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('every module boots and serves', () => {
  test.each(MODULE_NAMES)(
    '%s module boots and serves',
    name => {
      const { code, output } = bootModule(name);
      if (code !== 0) {
        throw new Error(`Module "${name}" failed to boot:\n${output}`);
      }
      expect(output).toContain('PASS');
      expect(output).not.toContain('FAIL');
    },
    30000
  );
});

const delay = (ms: number) => new Promise(done => setTimeout(done, ms));

/** A port nothing is listening on. */
const freePort = () =>
  new Promise<number>(done => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

/**
 * One Socket.IO client over a WebSocket, speaking the wire protocol directly:
 * open the transport, join the `/realtime` namespace, emit `join` with an ack
 * id and resolve with the namespace socket id and the acknowledgement.
 */
function joinOverSocketIO(port: number, room: string): Promise<{ sid: string; ack: unknown }> {
  return new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const timer = setTimeout(() => fail(new Error('no Socket.IO acknowledgement')), 5000);
    let sid = '';
    ws.on('error', fail);
    ws.on('message', raw => {
      const packet = raw.toString();
      if (packet.startsWith('0')) {
        ws.send('40/realtime,');
      } else if (packet.startsWith('40/realtime,')) {
        sid = JSON.parse(packet.slice('40/realtime,'.length)).sid;
        ws.send(`42/realtime,1${JSON.stringify(['join', { room }])}`);
      } else if (packet.startsWith('43/realtime,1')) {
        clearTimeout(timer);
        ws.close();
        done({ sid, ack: JSON.parse(packet.slice('43/realtime,1'.length))[0] });
      }
    });
  });
}

describe('a project with realtime added boots as generated', () => {
  test('the entry `add realtime` wrote listens and answers a Socket.IO client', async () => {
    const work = await mkdtemp(join(tmpdir(), 'moro-add-boot-'));
    const output: string[] = [];
    let server: ReturnType<typeof spawn> | undefined;
    try {
      // A minimal app, then `add realtime`; the generated entry is run unedited.
      await mkdir(join(work, 'src'), { recursive: true });
      await writeFile(
        join(work, 'src', 'index.ts'),
        [
          "import { createApp } from '@morojs/moro';",
          '',
          'const app = await createApp();',
          '',
          "app.get('/health', () => ({ ok: true }));",
          '',
          "app.listen(Number(process.env.PORT), () => console.log('listening'));",
          '',
        ].join('\n')
      );
      await writeFile(join(work, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
      await addModule({ module: 'realtime', projectDir: work });
      const entry = await readFile(join(work, 'src', 'index.ts'), 'utf8');

      // The project resolves its packages from this package's node_modules.
      await symlink(join(packageRoot, 'node_modules'), join(work, 'node_modules'), 'dir');
      const port = await freePort();
      server = spawn('node', ['--import', 'tsx', join(work, 'src', 'index.ts')], {
        cwd: packageRoot,
        env: { ...process.env, PORT: String(port), LOG_LEVEL: 'error' },
      });
      let exited: number | null = null;
      server.stdout?.on('data', chunk => output.push(String(chunk)));
      server.stderr?.on('data', chunk => output.push(String(chunk)));
      server.on('exit', code => (exited = code ?? 1));

      let health = 0;
      for (let i = 0; i < 100 && exited === null && health !== 200; i++) {
        await delay(100);
        health = await fetch(`http://127.0.0.1:${port}/health`).then(
          res => res.status,
          () => 0
        );
      }
      if (health !== 200) {
        throw new Error(`The generated entry did not start:\n${entry}\n${output.join('')}`);
      }

      const { sid, ack } = await joinOverSocketIO(port, 'lobby');
      expect(sid).not.toBe('');
      expect(ack).toEqual({ joined: 'lobby', members: [sid] });
    } finally {
      server?.kill('SIGKILL');
      await rm(work, { recursive: true, force: true });
    }
  }, 30000);
});
