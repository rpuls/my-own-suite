import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const source = fs.readFileSync(new URL('../../suite-manager/frontend/src/lib/api.ts', import.meta.url), 'utf8');
const { jsonResponse } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);

// During a domain move the web server answered the old name with an empty 200,
// which reached the AI panel as data and took the whole Settings page down.
test('a success that is not JSON is an error, never data', async () => {
  await assert.rejects(jsonResponse(new Response('', { status: 200 }), 'Unable to load.'), { message: 'Unable to load.' });
  await assert.rejects(jsonResponse(new Response('<!DOCTYPE html><p>Hi</p>', { headers: { 'Content-Type': 'text/html' }, status: 200 }), 'Unable to load.'), { message: 'Unable to load.' });
});

test('a JSON answer is returned on success and reported with its reference on failure', async () => {
  assert.deepEqual(await jsonResponse(Response.json({ clients: [] }), 'Unable to load.'), { clients: [] });
  await assert.rejects(jsonResponse(Response.json({ error: 'Internal server error.', reference: 'r-1' }, { status: 500 }), 'Unable to load.'), { message: 'Internal server error. (reference r-1)' });
  await assert.rejects(jsonResponse(new Response('', { status: 502 }), 'Unable to load.'), { message: 'Unable to load.' });
});
