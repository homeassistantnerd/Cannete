import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaSessionInfo } from '../src/core/types';
import { HelperClient } from '../src/electron/helperClient';

const SAMPLE_SESSION: MediaSessionInfo = {
  id: 'spotify-session-1',
  aumid: 'SpotifyAB.SpotifyMusic',
  processName: 'Spotify.exe',
  displayName: 'Spotify',
  kind: 'spotify',
  isBrowser: false,
  title: 'Night Drive',
  artist: 'Synthwave Artist',
  album: 'Neon',
  playbackStatus: 'playing',
  volume: 0.85,
  isDucked: false,
};

const FAKE_HELPER_SCRIPT = `
const readline = require('node:readline');

const sessions = ${JSON.stringify([SAMPLE_SESSION])};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const { id, method, params } = req;

  switch (method) {
    case 'ping':
      send({ id, ok: true, result: { pong: true, platform: 'mock' } });
      break;
    case 'get_sessions':
      // Emit a malformed line and a CRLF response to verify resilient parsing.
      process.stdout.write('not valid json {\\n');
      process.stdout.write(JSON.stringify({ id, ok: true, result: { sessions } }) + '\\r\\n');
      break;
    case 'get_probe':
      send({ id, ok: true, result: { isMouseDown: true, resolveAudioPeak: 0.125 } });
      // Trigger an unsolicited push event right after probe so tests can observe it.
      send({ event: 'sessions_updated', data: { sessions: [{ ...sessions[0], title: 'Pushed Track' }] } });
      break;
    case 'duck_app':
      if (params.processName === 'Fail.exe') {
        send({ id, ok: false, error: 'Target process not found' });
      } else {
        const valid = params.processName === 'Spotify.exe' && params.factor === 0.2 && params.fadeMs === 120;
        send({ id, ok: true, result: { applied: valid } });
      }
      break;
    case 'restore_app':
      send({
        id,
        ok: true,
        result: { applied: params.processName === 'Spotify.exe' && params.fadeMs === 350 },
      });
      break;
    case 'restore_all':
      send({ id, ok: true, result: { applied: typeof params.fadeMs === 'number' } });
      break;
    case 'media_control':
      send({
        id,
        ok: true,
        result: { applied: params.sessionId === 'spotify-session-1' && params.action === 'pause' },
      });
      break;
    case 'shutdown':
      send({ id, ok: true, result: { ok: true } });
      setTimeout(() => process.exit(0), 10);
      break;
    default:
      send({ id, ok: false, error: 'Unknown method: ' + method });
      break;
  }
});
`;

function createClient(script: string = FAKE_HELPER_SCRIPT): HelperClient {
  const spawnWrapper = ((_cmd: string, _args: readonly string[], opts?: object) =>
    spawn(process.execPath, ['-e', script], opts ?? { stdio: ['pipe', 'pipe', 'pipe'] })) as typeof spawn;

  return new HelperClient({
    executablePath: 'fake-canette-helper',
    requestTimeoutMs: 2000,
    spawnFn: spawnWrapper,
  });
}

describe('HelperClient', () => {
  const clients: HelperClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      const client = clients.pop()!;
      await client.shutdown();
    }
  });

  it('starts over real stdio NDJSON and executes all RPC methods cleanly', async () => {
    const client = createClient();
    clients.push(client);

    expect(await client.start()).toBe(true);
    expect(client.isConnected()).toBe(true);
    expect(await client.ping()).toBe(true);

    // Also verifies malformed stdout line is ignored and CRLF line terminator is handled.
    expect(await client.getSessions()).toEqual([SAMPLE_SESSION]);

    const probe = await client.getProbe();
    expect(probe).toEqual({ isMouseDown: true, resolveAudioPeak: 0.125 });

    expect(await client.duckApp('Spotify.exe', 0.2, 120)).toBe(true);
    expect(await client.restoreApp('Spotify.exe', 350)).toBe(true);
    expect(await client.restoreAll(0)).toBe(true);
    expect(await client.mediaControl('spotify-session-1', 'pause')).toBe(true);

    await client.shutdown();
    expect(client.isConnected()).toBe(false);
  });

  it('delivers unsolicited sessions_updated push events and supports unsubscribe', async () => {
    const client = createClient();
    clients.push(client);

    let resolveFirst!: () => void;
    const firstEvent = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const received: MediaSessionInfo[][] = [];
    const unsubscribe = client.onSessionsUpdated((sessions) => {
      received.push(sessions);
      resolveFirst();
    });

    expect(await client.start()).toBe(true);
    await client.getProbe();
    await firstEvent;

    expect(received).toHaveLength(1);
    expect(received[0][0].title).toBe('Pushed Track');

    unsubscribe();
    await client.getProbe();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received).toHaveLength(1);
  });

  it('rejects cleanly on RPC error response (ok: false)', async () => {
    const client = createClient();
    clients.push(client);

    expect(await client.start()).toBe(true);
    await expect(client.duckApp('Fail.exe', 0.2, 120)).rejects.toThrow('Target process not found');

    // Subsequent requests still succeed after an RPC error.
    expect(await client.ping()).toBe(true);
  });

  it('ignores malformed stdout lines gracefully without crashing or breaking pending RPCs', async () => {
    const noisyScript = `
const readline = require('node:readline');
process.stdout.write('startup banner garbage\\n');
process.stdout.write('{broken json\\n');
process.stdout.write('42\\n');
process.stdout.write('[]\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write('another malformed line\\n');
  if (req.method === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, platform: 'mock' } }) + '\\n');
  } else if (req.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + '\\n');
    setTimeout(() => process.exit(0), 10);
  } else {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { applied: true } }) + '\\n');
  }
});
`;
    const client = createClient(noisyScript);
    clients.push(client);

    expect(await client.start()).toBe(true);
    expect(await client.ping()).toBe(true);
  });
});
