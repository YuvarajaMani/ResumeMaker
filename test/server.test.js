// Tests for server.js. Run with: npm test (Node's built-in test runner, no dependencies).
// Each test run uses its own temporary data folder, so your real resume-data.json is never touched.
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createServer, configFromEnv, findBrowser, pdfFileName, normalizeFolder, readSettings } = require('../server.js');

let server;
let base;
let tmp;
let dataFile;
let backupDir;

const APP = { 'X-Resume-Builder': '1', 'Content-Type': 'application/json', Origin: 'http://localhost:5173' };
const resume = (savedAt, name = 'Test') => ({ savedAt, state: { meta: { name }, header: { name }, design: {}, sections: [] } });
const put = (body, headers = APP) => fetch(`${base}/api/resume`, { method: 'PUT', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-builder-test-'));
  dataFile = path.join(tmp, 'resume-data.json');
  backupDir = path.join(tmp, 'backups');
  server = createServer({ dataFile, backupDir, backupKeep: 2, backupEveryMs: 0, quiet: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('serves the app files with security headers', async () => {
  for (const [p, type] of [['/', 'text/html'], ['/styles.css', 'text/css'], ['/app.js', 'text/javascript']]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), new RegExp(type));
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
  }
});

test('answers a repeat request with 304 when the file has not changed', async () => {
  const first = await fetch(`${base}/app.js`);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  const again = await fetch(`${base}/app.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
});

test('returns 404 for unknown files and never serves other project files', async () => {
  for (const p of ['/server.js', '/package.json', '/resume-data.json', '/../server.js', '/nope']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 404, p);
  }
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
});

test('refuses requests addressed to another host name (DNS rebinding)', async () => {
  const port = server.address().port;
  const r = await new Promise((resolve, reject) => {
    const http = require('http');
    http.get({ host: '127.0.0.1', port, path: '/api/resume', headers: { Host: 'evil.example' } }, resolve).on('error', reject);
  });
  r.resume();
  assert.equal(r.statusCode, 421);
});

test('GET /api/resume is empty before the first save', async () => {
  const r = await fetch(`${base}/api/resume`);
  assert.equal(r.status, 204);
});

test('rejects writes that do not come from the app', async () => {
  assert.equal((await put(resume(1), { 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await put(resume(1), { ...APP, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await put(resume(1), { ...APP, 'Content-Type': 'text/plain' })).status, 415);
});

test('rejects bodies that are not a resume', async () => {
  assert.equal((await put('{not json')).status, 400);
  assert.equal((await put({ savedAt: 1 })).status, 400);
  assert.equal((await put({ state: { sections: [] } })).status, 400);
  assert.equal((await put(resume(Date.now() + 3 * 24 * 3600 * 1000))).status, 400);
  assert.equal(fs.existsSync(dataFile), false);
});

test('saves, returns the saved copy, and reports where it is stored', async () => {
  const r = await put(resume(1000, 'First'));
  assert.equal(r.status, 200);
  const saved = await (await fetch(`${base}/api/resume`)).json();
  assert.equal(saved.savedAt, 1000);
  assert.equal(saved.state.meta.name, 'First');
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.equal(info.file, dataFile);
  assert.equal(info.exists, true);
  assert.ok(info.size > 0);
});

test('never lets an older copy overwrite a newer one', async () => {
  assert.equal((await put(resume(5000, 'Newer'))).status, 200);
  const stale = await put(resume(2000, 'Stale tab'));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).state.meta.name, 'Newer');
  const saved = await (await fetch(`${base}/api/resume`)).json();
  assert.equal(saved.state.meta.name, 'Newer');
});

test('handles many saves at once without corrupting the file', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => put(resume(10000 + i, `Save ${i}`))));
  for (const r of results) assert.ok([200, 409].includes(r.status));
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(saved.savedAt, 10019);
  assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')), []);
});

test('keeps backups of earlier saves and prunes old ones', async () => {
  for (let i = 0; i < 4; i++) {
    assert.equal((await put(resume(20000 + i))).status, 200);
    await new Promise((r) => setTimeout(r, 5)); // distinct backup file names
  }
  const backups = fs.readdirSync(backupDir).filter((f) => f.startsWith('resume-data-'));
  assert.equal(backups.length, 2);
});

test('stores the resume in the Resume folder by default, and DATA_DIR moves it', () => {
  const def = configFromEnv({});
  const expected = process.platform === 'win32' ? 'C:\\Resume' : path.join(os.homedir(), 'Resume');
  assert.equal(def.dataDir, expected);
  assert.equal(def.dataFile, path.join(expected, 'resume-data.json'));
  assert.equal(def.backupDir, path.join(expected, 'backups'));

  assert.equal(def.defaultLocation, true);
  const custom = configFromEnv({ DATA_DIR: tmp });
  assert.equal(custom.defaultLocation, false); // a chosen folder never takes over the old project-folder resume
  assert.equal(custom.dataFile, path.join(tmp, 'resume-data.json'));
  assert.equal(custom.backupDir, path.join(tmp, 'backups'));
  assert.equal(configFromEnv({ DATA_DIR: tmp, DATA_FILE: path.join(tmp, 'x.json') }).dataFile, path.join(tmp, 'x.json'));
});

test('names exported PDFs safely after the resume', () => {
  assert.equal(pdfFileName({ meta: { name: 'Jane Doe – Engineer' } }), 'Jane Doe – Engineer.pdf');
  assert.equal(pdfFileName({ meta: { name: 'a/b\\c:d*?"<>|e' } }), 'a b c d e.pdf');
  assert.equal(pdfFileName({ header: { name: 'Only Header' } }), 'Only Header.pdf');
  assert.equal(pdfFileName(null), 'Resume.pdf');
});

test('PDF export only runs for the app, and says so when no browser is installed', async () => {
  assert.equal((await fetch(`${base}/api/pdf`, { method: 'POST' })).status, 403);
  assert.equal((await fetch(`${base}/api/pdf`, { method: 'GET', headers: APP })).status, 405);

  const noBrowser = createServer({ dataFile, backupDir, quiet: true, browser: null });
  await new Promise((r) => noBrowser.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://localhost:${noBrowser.address().port}/api/pdf`, { method: 'POST', headers: { ...APP, Origin: `http://localhost:${noBrowser.address().port}` } });
    assert.equal(r.status, 501);
    assert.equal((await r.json()).error, 'no-browser');
  } finally {
    await new Promise((r) => noBrowser.close(r));
  }
});

// Links inside a PDF, from its (possibly compressed) objects.
function pdfLinks(buf) {
  const chunks = [buf];
  const text = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    try { chunks.push(zlib.inflateSync(buf.subarray(start, end))); } catch (e) { /* not deflate */ }
  }
  const links = new Set();
  for (const c of chunks) for (const x of c.toString('latin1').matchAll(/\/URI\s*\(([^)]*)\)/g)) links.add(x[1]);
  return [...links];
}

test('exports a real PDF with clickable contact links', { skip: !findBrowser() && 'no Chrome or Edge installed', timeout: 90000 }, async () => {
  const data = resume(Date.now(), 'Link Test');
  Object.assign(data.state.header, { name: 'Link Test', email: 'link.test@example.com', phone: '+1 555 010 2030', link: 'https://www.linkedin.com/in/link-test', linkText: 'LinkedIn' });
  data.state.design = { layout: 'single' };
  data.state.sections = [{ type: 'summary', items: [{ text: 'Testing PDF export.' }] }];
  assert.equal((await put(data)).status, 200);

  const r = await fetch(`${base}/api/pdf`, { method: 'POST', headers: APP, body: '{}' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  const pdf = Buffer.from(await r.arrayBuffer());
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const links = pdfLinks(pdf);
  assert.ok(links.includes('mailto:link.test@example.com'), `links found: ${links.join(', ')}`);
  assert.ok(links.includes('tel:+15550102030'), `links found: ${links.join(', ')}`);
  assert.ok(links.includes('https://www.linkedin.com/in/link-test'), `links found: ${links.join(', ')}`);

  const savedTo = decodeURIComponent(r.headers.get('x-saved-to'));
  assert.equal(savedTo, path.join(tmp, 'Link Test.pdf'));
  assert.ok(fs.existsSync(savedTo));
});

test('reads a typed save folder as a full path', () => {
  const abs = path.join(os.tmpdir(), 'My Resume');
  assert.equal(normalizeFolder(abs), abs);
  assert.equal(normalizeFolder(`  "${abs}"  `), abs); // Explorer's "Copy as path" adds quotes
  assert.equal(normalizeFolder('~'), os.homedir());
  assert.equal(normalizeFolder(path.join('~', 'Resume')), path.join(os.homedir(), 'Resume'));
  for (const bad of ['', '   ', 'Resume', './Resume', null, 42, 'a\0b']) assert.equal(normalizeFolder(bad), '', String(bad));
});

test('a folder remembered in settings becomes the save folder, unless DATA_DIR is set', () => {
  const chosen = path.join(tmp, 'chosen');
  const cfg = configFromEnv({}, { folder: chosen });
  assert.equal(cfg.dataFile, path.join(chosen, 'resume-data.json'));
  assert.equal(cfg.backupDir, path.join(chosen, 'backups'));
  assert.equal(cfg.defaultLocation, false);
  assert.equal(cfg.locationFromEnv, false);
  assert.equal(configFromEnv({ DATA_DIR: tmp }, { folder: chosen }).dataFile, path.join(tmp, 'resume-data.json'));
  assert.equal(configFromEnv({ DATA_DIR: tmp }).locationFromEnv, true);
  assert.equal(configFromEnv({}, { folder: 'relative' }).dataFile, configFromEnv({}).dataFile);
});

test('moves the resume to a new save folder and remembers it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-builder-move-'));
  const settingsFile = path.join(dir, 'settings.json');
  const s = createServer({ dataFile: path.join(dir, 'a', 'resume-data.json'), backupDir: path.join(dir, 'a', 'backups'), settingsFile, backupKeep: 0, quiet: true });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${s.address().port}`;
  const headers = { ...APP, Origin: url };
  const move = (folder, h = headers) => fetch(`${url}/api/location`, { method: 'POST', headers: h, body: JSON.stringify({ folder }) });
  try {
    await fetch(`${url}/api/resume`, { method: 'PUT', headers, body: JSON.stringify(resume(Date.now(), 'Mover')) });

    // Only the app may move it, and only to a full path that can be written.
    assert.equal((await move(path.join(dir, 'b'), { 'Content-Type': 'application/json' })).status, 403);
    assert.equal((await move('relative\\folder')).status, 400);
    fs.writeFileSync(path.join(dir, 'a-file'), 'x');
    const notDir = await move(path.join(dir, 'a-file'));
    assert.equal(notDir.status, 400);
    assert.match((await notDir.json()).message, /Can't save to/);

    // A resume already in the target folder is kept, renamed.
    const target = path.join(dir, 'b', 'nested');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'resume-data.json'), JSON.stringify(resume(1, 'Old')));
    const r = await move(`"${target}"`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.file, path.join(target, 'resume-data.json'));
    assert.equal(body.remembered, true);
    assert.ok(body.keptExisting && fs.existsSync(body.keptExisting));
    assert.equal(JSON.parse(fs.readFileSync(body.keptExisting, 'utf8')).state.meta.name, 'Old');
    assert.equal(JSON.parse(fs.readFileSync(body.file, 'utf8')).state.meta.name, 'Mover');
    assert.ok(fs.existsSync(path.join(dir, 'a', 'resume-data.json')), 'the old copy is left in place');
    assert.deepEqual(readSettings(settingsFile), { folder: target });

    // Saves and info now use the new folder.
    await fetch(`${url}/api/resume`, { method: 'PUT', headers, body: JSON.stringify(resume(Date.now() + 1000, 'After')) });
    assert.equal(JSON.parse(fs.readFileSync(body.file, 'utf8')).state.meta.name, 'After');
    const info = await (await fetch(`${url}/api/info`)).json();
    assert.equal(info.folder, target);
    assert.equal(info.canChangeFolder, true);
  } finally {
    await new Promise((r) => s.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the save folder cannot be changed in the app when DATA_DIR sets it', async () => {
  const s = createServer({ dataFile, backupDir, quiet: true, locationFromEnv: true });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${s.address().port}`;
  try {
    const r = await fetch(`${url}/api/location`, { method: 'POST', headers: { ...APP, Origin: url }, body: JSON.stringify({ folder: path.join(tmp, 'elsewhere') }) });
    assert.equal(r.status, 409);
    assert.equal((await (await fetch(`${url}/api/info`)).json()).canChangeFolder, false);
    assert.ok(!fs.existsSync(path.join(tmp, 'elsewhere')));
  } finally {
    await new Promise((r) => s.close(r));
  }
});

// Several resumes, on a server of their own so they don't affect the tests above.
async function withServer(fn, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-builder-multi-'));
  const srv = createServer({ dataFile: path.join(dir, 'resume-data.json'), backupDir: path.join(dir, 'backups'), backupKeep: 2, backupEveryMs: 0, quiet: true, ...opts });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${srv.address().port}`;
  const headers = { ...APP, Origin: url };
  const putId = (id, body) => fetch(`${url}/api/resume${id ? `?id=${id}` : ''}`, { method: 'PUT', headers, body: JSON.stringify(body) });
  try {
    await fn({ dir, url, headers, putId });
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('keeps several resumes, each in its own file', () => withServer(async ({ dir, url, putId }) => {
  assert.equal((await putId(null, resume(1000, 'Main one'))).status, 200);
  assert.equal((await putId('abcd1234', resume(2000, 'For Acme'))).status, 200);
  assert.ok(fs.existsSync(path.join(dir, 'resume-data.json')));
  assert.ok(fs.existsSync(path.join(dir, 'resumes', 'abcd1234.json')));

  assert.equal((await (await fetch(`${url}/api/resume`)).json()).state.meta.name, 'Main one');
  assert.equal((await (await fetch(`${url}/api/resume?id=main`)).json()).state.meta.name, 'Main one');
  assert.equal((await (await fetch(`${url}/api/resume?id=abcd1234`)).json()).state.meta.name, 'For Acme');
  assert.equal((await fetch(`${url}/api/resume?id=zzzz9999`)).status, 204);

  const list = await (await fetch(`${url}/api/resumes`)).json();
  assert.deepEqual(list.resumes.map((r) => [r.id, r.name, r.savedAt]), [['abcd1234', 'For Acme', 2000], ['main', 'Main one', 1000]]);
  assert.deepEqual(list.deleted, []);

  const info = await (await fetch(`${url}/api/info?id=abcd1234`)).json();
  assert.equal(info.file, path.join(dir, 'resumes', 'abcd1234.json'));
  assert.equal(info.folder, dir);

  // Ids that could reach other files are refused.
  for (const bad of ['..%2Fx', 'ABCD1234', 'ab', 'abc.json', 'a'.repeat(33)]) {
    assert.equal((await fetch(`${url}/api/resume?id=${bad}`)).status, 400, bad);
  }
}));

test('each resume keeps its own backups', () => withServer(async ({ dir, putId }) => {
  for (const t of [1000, 2000, 3000, 4000]) {
    assert.equal((await putId(null, resume(t, 'Main'))).status, 200);
    assert.equal((await putId('abcd1234', resume(t, 'Other'))).status, 200);
  }
  const files = fs.readdirSync(path.join(dir, 'backups'));
  assert.equal(files.filter((f) => f.startsWith('resume-data-')).length, 2);
  assert.equal(files.filter((f) => f.startsWith('abcd1234-')).length, 2);
}));

test('deletes a resume by moving it to resumes/deleted, but never the last one', () => withServer(async ({ dir, url, headers, putId }) => {
  await putId(null, resume(1000, 'Main'));
  await putId('abcd1234', resume(2000, 'Other'));

  assert.equal((await fetch(`${url}/api/resume?id=abcd1234`, { method: 'DELETE' })).status, 403);
  const r = await fetch(`${url}/api/resume?id=abcd1234`, { method: 'DELETE', headers });
  assert.equal(r.status, 200);
  const res = await r.json();
  assert.ok(fs.existsSync(res.keptAt));
  assert.equal(path.dirname(res.keptAt), path.join(dir, 'resumes', 'deleted'));
  assert.ok(!fs.existsSync(path.join(dir, 'resumes', 'abcd1234.json')));

  let list = await (await fetch(`${url}/api/resumes`)).json();
  assert.deepEqual(list.resumes.map((x) => x.id), ['main']);
  assert.deepEqual(list.deleted, ['abcd1234']);

  assert.equal((await fetch(`${url}/api/resume?id=abcd1234`, { method: 'DELETE', headers })).status, 404);
  const last = await fetch(`${url}/api/resume?id=main`, { method: 'DELETE', headers });
  assert.equal(last.status, 409);
  assert.equal((await last.json()).error, 'last');
  assert.ok(fs.existsSync(path.join(dir, 'resume-data.json')));

  // Saving it again brings it back, and it is no longer reported as deleted.
  await putId('abcd1234', resume(3000, 'Other'));
  list = await (await fetch(`${url}/api/resumes`)).json();
  assert.deepEqual(list.resumes.map((x) => x.id), ['abcd1234', 'main']);
  assert.deepEqual(list.deleted, []);
}));

test('changing the save folder moves every resume', () => withServer(async ({ dir, url, headers, putId }) => {
  await putId(null, resume(1000, 'Main'));
  await putId('abcd1234', resume(2000, 'Other'));
  const to = path.join(dir, 'moved');
  const r = await fetch(`${url}/api/location`, { method: 'POST', headers, body: JSON.stringify({ folder: to }) });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(to, 'resumes', 'abcd1234.json'), 'utf8')).state.meta.name, 'Other');
  const list = await (await fetch(`${url}/api/resumes`)).json();
  assert.deepEqual(list.resumes.map((x) => x.id), ['abcd1234', 'main']);
  assert.equal((await (await fetch(`${url}/api/info?id=abcd1234`)).json()).file, path.join(to, 'resumes', 'abcd1234.json'));
}));

test('rejects unsupported methods', async () => {
  assert.equal((await fetch(`${base}/api/resume`, { method: 'PATCH', headers: APP })).status, 405);
  assert.equal((await fetch(`${base}/api/resumes`, { method: 'POST', headers: APP })).status, 405);
  assert.equal((await fetch(`${base}/app.js`, { method: 'POST' })).status, 405);
});
