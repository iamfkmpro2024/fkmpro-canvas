// User-added APIs (customProviders): validation, masked settings, dynamic providers/catalog/balances.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-custom-test-'));
process.env.FKM_DATA = DATA;
const settings = await import('../server/settings.mjs');
const catalog = await import('../server/catalog.mjs');

let srv; let base;
const listen = () => new Promise((resolve) => {
  srv = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/v1/models') {
      const ok = /Bearer sk-testgood1234567890/.test(req.headers.authorization || '');
      return ok ? json(200, { data: [{ id: 'gpt-image-custom' }, { id: 'gpt-5.6-custom' }, { id: 'seedance-custom' }] }) : json(401, { error: { message: 'bad key' } });
    }
    if (req.url === '/api/pricing') return json(200, { data: [] });
    if (req.url === '/openapi/v1/image-generations/models') return json(200, { code: 0, data: [] });
    if (req.url === '/openapi/v1/video-generations/models') return json(200, { code: 0, data: [] });
    if (req.url === '/openapi/v1/balance') return json(200, { code: 0, data: { balance: 12.5, frozen: 1.2 } });
    if (req.url === '/v1/usage') return json(200, { object: 'usage', balance_points: 448, api_tasks: { active: 0 } });
    json(404, { error: 'not found' });
  });
  srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${srv.address().port}`; resolve(); });
});
after(() => { try { srv?.close(); } catch {} fs.rmSync(DATA, { recursive: true, force: true }); });

test('custom APIs: validation, masked public settings, dynamic catalog and balances', async () => {
  await listen();
  // invalid definitions are refused
  assert.throws(() => settings.patchSettings({ customProviders: [{ id: 'bad id', type: 'goodapi', label: 'X', baseUrl: base }] }), /Identifiant/);
  assert.throws(() => settings.patchSettings({ customProviders: [{ id: 'api_okid12345', type: 'goodapi', label: 'X', baseUrl: 'file:///etc/passwd' }] }), /Adresse invalide/);
  assert.throws(() => settings.patchSettings({ customProviders: [{ id: 'api_okid12345', type: 'goodapi', label: 'X', baseUrl: '' }] }), /Adresse manquante/);

  const goodKey = 'sk-testgood1234567890';
  const guaguKey = `sk-guagu-${'a'.repeat(48)}`;
  const pub = settings.patchSettings({
    customProviders: [
      { id: 'api_testgood01', type: 'goodapi', label: 'Mon GoodAPI', enabled: true, baseUrl: `${base}/`, keys: { image: { key: goodKey }, text: { key: goodKey }, video: { key: goodKey } } },
      { id: 'api_testguag01', type: 'guagu', label: 'Mon Guagu', enabled: true, baseUrl: base, key: { key: guaguKey } },
    ],
  });
  assert.equal(pub.customProviders.length, 2);
  assert.equal(pub.customProviders[0].baseUrl, base); // trailing slash trimmed
  assert.equal(pub.customProviders[0].keys.image.found, true);
  assert.equal(pub.customProviders[0].keys.image.inline, true);
  // secrets never leave the server in the public settings
  const raw = JSON.stringify(pub);
  assert.ok(!raw.includes(goodKey));
  assert.ok(!raw.includes(guaguKey));
  // previews are masked
  assert.match(pub.customProviders[0].keys.image.preview, /^sk-…\d|\d$/);
  // existing settings are kept when a key is not sent again
  const pub2 = settings.patchSettings({ customProviders: [{ id: 'api_testgood01', type: 'goodapi', label: 'Mon GoodAPI', enabled: true, baseUrl: base, keys: { image: { file: '' } } }] });
  assert.equal(pub2.customProviders[0].keys.image.found, true);
  assert.equal(pub2.customProviders.length, 1); // only the sent list is kept
  // put the second back for the catalog test
  settings.patchSettings({ customProviders: [
    { id: 'api_testgood01', type: 'goodapi', label: 'Mon GoodAPI', enabled: true, baseUrl: base, keys: { image: { key: goodKey }, text: { key: goodKey }, video: { key: goodKey } } },
    { id: 'api_testguag01', type: 'guagu', label: 'Mon Guagu', enabled: true, baseUrl: base, key: { key: guaguKey } },
  ] });

  catalog.invalidateCatalog();
  const list = catalog.providerList();
  assert.deepEqual(list.map((p) => p.name), ['goodapi', 'guagu', 'api_testgood01', 'api_testguag01', 'demo']);
  assert.equal(list.find((p) => p.name === 'api_testguag01').hasBalance, true);

  const c = await catalog.getCatalog({ refresh: true });
  assert.equal(c.providers.api_testgood01.ok, true, JSON.stringify(c.providers.api_testgood01));
  assert.equal(c.providers.api_testgood01.label, 'Mon GoodAPI');
  const customModel = c.image.find((m) => m.id === 'api_testgood01:gpt-image-custom');
  assert.ok(customModel, 'custom goodapi image model present');
  assert.equal(customModel.provider, 'api_testgood01');
  assert.equal(customModel.providerLabel, 'Mon GoodAPI');
  assert.equal(customModel.providerType, 'goodapi');
  assert.equal(c.providers.api_testguag01.ok, true, JSON.stringify(c.providers.api_testguag01));
  assert.equal(c.providers.api_testguag01.label, 'Mon Guagu');

  // provider instances work through the dynamic registry
  assert.equal(catalog.PROVIDERS.api_testgood01.type, 'goodapi');
  assert.equal(catalog.PROVIDERS.api_testguag01.type, 'guagu');
  const bal = await catalog.PROVIDERS.api_testguag01.balance();
  assert.deepEqual(bal, { amount: 12.5, frozen: 1.2, unit: 'cr Mon Guagu' });
  const t = await catalog.PROVIDERS.api_testgood01.test();
  assert.equal(t.ok, true);
  assert.match(t.message, /1 modèles image · 1 vidéo · 1 texte/);
  // GoodAPI-style gateways without /api/usage/token/ (e.g. Zhiying AI) expose their balance on /v1/usage
  const gbal = await catalog.PROVIDERS.api_testgood01.balance();
  assert.deepEqual(gbal, { amount: 448, unit: 'cr Mon GoodAPI' });
});
