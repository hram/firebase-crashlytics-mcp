import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('stdio exposes the tools and guides setup without credentials', async (t) => {
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.mjs', import.meta.url))],
    env: {
      FIREBASE_CRASHLYTICS_PROJECT_ID: 'example-project',
      FIREBASE_CRASHLYTICS_APP_ID: 'android:com.example.demo',
    },
  }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 9);
  const setup = await client.callTool({ name: 'crashlytics_setup', arguments: {} });
  assert.equal(setup.structuredContent.credentials, 'missing_or_invalid');
  assert.equal(setup.structuredContent.app_id, 'android:com.example.demo');
  const probe = await client.callTool({ name: 'crashlytics_setup', arguments: { check_access: true } });
  assert.deepEqual(probe.structuredContent.access, { status: 'error', code: 'config_error' });
  const note = tools.find(({ name }) => name === 'firebase_create_crash_issue_note');
  assert.equal(note.annotations.readOnlyHint, false);
  const createNote = await client.callTool({
    name: note.name,
    arguments: { project_id: 'example-project', app_id: 'android:com.example.demo', issue_id: 'a', body: 'Example', confirmed: true },
  });
  assert.equal(createNote.isError, true);
  assert.match(createNote.content[0].text, /Writing notes is disabled/);
});
