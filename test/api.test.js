// Client + tool tests for the Zoom RTMS additions - mocked fetch, no network.
process.env.MEETSTREAM_TELEMETRY = '0'; // keep tool calls below offline

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MeetStreamClient, redactZoomApps } from '../src/api.js';
import { createServer } from '../src/server.js';

function jsonMock(body = {}, status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
}
const route = (call) => [call.method, call.url.replace(/^.*\/api\/v1/, '')];

test('Zoom RTMS client methods: method + path', async () => {
  const f = jsonMock({});
  const c = new MeetStreamClient('K', { fetchImpl: f });
  await c.listZoomApps();
  await c.rtmsSession('af6f-1');
  await c.leaveRtmsSession('af6f-1');
  assert.deepEqual(f.calls.map(route), [
    ['GET', '/zoom/oauth/apps'],
    ['GET', '/meeting_direct_connect/af6f-1'],
    ['POST', '/meeting_direct_connect/af6f-1/leave'],
  ]);
  assert.equal(f.calls[0].auth, 'Token K');
  assert.equal(f.calls[2].body, undefined);
});

test('RTMS session ids are path-encoded', async () => {
  const f = jsonMock({});
  await new MeetStreamClient('K', { fetchImpl: f }).rtmsSession('../bots');
  assert.equal(route(f.calls[0])[1], '/meeting_direct_connect/..%2Fbots');
});

test('non-RTMS bot surfaces the 404 from /meeting_direct_connect', async () => {
  const f = jsonMock({ message: 'Not a Zoom RTMS session' }, 404);
  const c = new MeetStreamClient('K', { fetchImpl: f });
  await assert.rejects(() => c.rtmsSession('b1'), (e) => e.status === 404 && /Not a Zoom RTMS session/.test(e.message));
});

test('redactZoomApps drops credentials from a list or a single app', () => {
  const app = { zoom_oauth_app_id: 'zoa_1', client_id: 'cid', client_secret: 's', webhook_secret: 'w', webhook_url: 'https://x/webhook', rtms: { enabled: true } };
  assert.deepEqual(redactZoomApps({ apps: [app], count: 1 }), {
    apps: [{ zoom_oauth_app_id: 'zoa_1', client_id: 'cid', webhook_url: 'https://x/webhook', rtms: { enabled: true } }], count: 1,
  });
  assert.equal(redactZoomApps(app).client_secret, undefined);
  assert.equal(redactZoomApps(null), null);
});

async function connect(fetchImpl) {
  const server = createServer({ apiKey: 'K', fetchImpl });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientT);
  return client;
}

test('list_zoom_apps tool returns webhook_url + rtms and never a secret', async () => {
  const f = jsonMock({ apps: [{ zoom_oauth_app_id: 'zoa_1', client_secret: 'LEAK', webhook_url: 'https://api/zoom/oauth-apps/zoa_1/webhook', rtms: { enabled: true } }], count: 1 });
  const client = await connect(f);
  const res = await client.callTool({ name: 'list_zoom_apps', arguments: {} });
  const text = res.content[0].text;
  assert.doesNotMatch(text, /LEAK|client_secret/);
  assert.equal(JSON.parse(text).apps[0].webhook_url, 'https://api/zoom/oauth-apps/zoa_1/webhook');
  assert.deepEqual(route(f.calls[0]), ['GET', '/zoom/oauth/apps']);
  await client.close();
});

test('get_rtms_session and leave_rtms_session hit /meeting_direct_connect', async () => {
  const f = jsonMock({ id: 'af6f', platform: 'ZoomRTMS' });
  const client = await connect(f);
  const got = await client.callTool({ name: 'get_rtms_session', arguments: { bot_id: 'af6f' } });
  assert.equal(JSON.parse(got.content[0].text).platform, 'ZoomRTMS');
  await client.callTool({ name: 'leave_rtms_session', arguments: { bot_id: 'af6f' } });
  assert.deepEqual(f.calls.map(route), [
    ['GET', '/meeting_direct_connect/af6f'],
    ['POST', '/meeting_direct_connect/af6f/leave'],
  ]);
  await client.close();
});

test('no tool takes a Zoom client secret', async () => {
  const client = await connect(jsonMock({}));
  const { tools } = await client.listTools();
  for (const t of tools) {
    const props = Object.keys(t.inputSchema?.properties || {});
    assert.ok(!props.some((p) => /secret/i.test(p)), `${t.name} takes a secret: ${props.join(', ')}`);
  }
  await client.close();
});
