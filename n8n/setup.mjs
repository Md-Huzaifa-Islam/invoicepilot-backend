// One-shot n8n setup (after n8n is healthy): owner account + public-API key for the app.
// Idempotent: an existing owner is reused and a working key is kept.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const base = process.env.N8N_URL ?? 'http://n8n:5678';
const email = process.env.N8N_OWNER_EMAIL;
const password = process.env.N8N_OWNER_PASSWORD;
const keyFile = process.env.API_KEY_FILE ?? '/n8n-shared/api-key';

async function rest(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), 'browser-id': 'invoicepilot-setup' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, json, text };
}

// /healthz answers before the REST API is mounted; wait until it really serves requests.
async function waitReady(timeoutMs = 180_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await rest('/rest/settings');
      if (r.res.ok && r.json?.data) return r;
    } catch {}
    if (Date.now() > until) throw new Error('n8n REST API did not become ready');
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function keyWorks(key) {
  const res = await fetch(`${base}/api/v1/workflows?limit=1`, { headers: { 'X-N8N-API-KEY': key } }).catch(() => null);
  return Boolean(res?.ok);
}

const settings = await waitReady();

if (existsSync(keyFile)) {
  const key = readFileSync(keyFile, 'utf8').trim();
  if (key && (await keyWorks(key))) {
    console.log('n8n-setup: API key already valid');
    process.exit(0);
  }
}

if (settings.json?.data?.userManagement?.showSetupOnFirstLoad) {
  const setup = await rest('/rest/owner/setup', {
    method: 'POST',
    body: { email, password, firstName: 'Finance', lastName: 'Admin' },
  });
  if (!setup.res.ok) throw new Error(`owner setup failed: ${setup.res.status} ${setup.text}`);
  console.log(`n8n-setup: owner ${email} created`);
}

const login = await rest('/rest/login', { method: 'POST', body: { emailOrLdapLoginId: email, password } });
if (!login.res.ok) throw new Error(`login failed: ${login.res.status} ${login.text}`);
const cookie = (login.res.headers.getSetCookie?.() ?? [login.res.headers.get('set-cookie')])
  .filter(Boolean)
  .map((c) => c.split(';')[0])
  .join('; ');

const created = await rest('/rest/api-keys', {
  method: 'POST',
  cookie,
  body: {
    label: `invoicepilot-api-${new Date().toISOString()}`,
    expiresAt: null,
    scopes: ['workflow:list', 'workflow:read', 'execution:list', 'execution:read'],
  },
});
const key = created.json?.data?.rawApiKey;
if (!created.res.ok || !key) throw new Error(`API key creation failed: ${created.res.status} ${created.text}`);
writeFileSync(keyFile, key + '\n', { mode: 0o644 });
console.log('n8n-setup: API key written');
