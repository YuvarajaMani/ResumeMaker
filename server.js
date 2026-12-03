// Local server for the Resume Builder. No dependencies: Node's standard library only.
//
// It serves the three app files and keeps the latest resume in resume-data.json, so edits
// survive closing the browser, switching browsers, or opening the app at another local address.
// It is built for one person on their own computer: it only listens on this machine and only
// accepts requests addressed to localhost.
//
// Settings (environment variables):
//   PORT           port to listen on (default 5173)
//   HOST           address to listen on (default 127.0.0.1; keep it local)
//   DATA_DIR       folder for the resume and its backups (default C:\Resume on Windows, ~/Resume elsewhere)
//   DATA_FILE      where the resume is saved (default <DATA_DIR>/resume-data.json)
//   BACKUP_DIR     where older copies are kept (default <DATA_DIR>/backups)
//   BACKUP_KEEP    how many backups to keep (default 20, 0 turns backups off)
//   BACKUP_EVERY   minutes between backups (default 10)
//   LOG            "info" (default) logs saves and errors, "quiet" logs errors only
//   CHROME_PATH    browser used to export PDFs (default: an installed Chrome or Edge)
//   SETTINGS_FILE  remembers the save folder picked in the app (default ~/.resume-builder.json)
//
// The save folder can also be changed in the app (click the save status, then Save folder).
// That choice is remembered in SETTINGS_FILE; DATA_DIR, DATA_FILE or BACKUP_DIR override it.
//
// Several resumes: the first one ("main") is DATA_FILE; every other one is resumes/<id>.json in
// the same folder. Deleting a resume moves its file to resumes/deleted, so it can be recovered.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const PDF_TIMEOUT_MS = 60000;

// A Chromium-based browser installed on this computer, used headless to export PDFs that keep
// their hyperlinks (unlike the Windows "Microsoft Print to PDF" printer).
function findBrowser(env = process.env) {
  const local = env.LOCALAPPDATA || '';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [env.CHROME_PATH];
  if (process.platform === 'win32') {
    candidates.push(
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      local && path.join(local, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

// A safe file name for the exported PDF, from the resume's name.
function pdfFileName(stateObj) {
  const raw = (stateObj && ((stateObj.meta && stateObj.meta.name) || (stateObj.header && stateObj.header.name))) || 'Resume';
  const clean = String(raw).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return `${clean || 'Resume'}.pdf`;
}

const ROOT = __dirname;
const MAX_BODY = 25 * 1024 * 1024; // photos are stored inline, so allow a generous size
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000; // reject save times more than a day ahead (bad clock)

const STATIC = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
};

// Web fonts come from Google Fonts; everything else is served by this server.
// Inline style attributes are needed because the page sets CSS variables and positions per element.
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// The resume lives outside the project, so it survives reinstalling or deleting the app.
const DEFAULT_DATA_DIR = process.platform === 'win32' ? 'C:\\Resume' : path.join(require('os').homedir(), 'Resume');
// Where earlier versions kept it; copied to the new folder once (see migrateLegacyData).
const LEGACY_DATA_FILE = path.join(ROOT, 'resume-data.json');
const LEGACY_BACKUP_DIR = path.join(ROOT, 'backups');
const DATA_NAME = 'resume-data.json';
const DEFAULT_SETTINGS_FILE = path.join(os.homedir(), '.resume-builder.json');

// Resume ids: "main" is the original resume-data.json; the app makes the others (lowercase letters and digits).
const MAIN_ID = 'main';
const ID_RE = /^[a-z0-9]{4,32}$/;
// The id a request names (?id=), or null if it isn't a valid one. No id means the main resume.
function resumeIdOf(value) {
  if (value == null || value === '' || value === MAIN_ID) return MAIN_ID;
  return ID_RE.test(value) ? value : null;
}
const stampNow = () => new Date().toISOString().replace(/[:.]/g, '-');

// The settings saved from the app (currently only the save folder). Missing or unreadable: none.
function readSettings(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch (e) {
    return {};
  }
}

// A folder typed or pasted by the user, as an absolute path. Surrounding quotes (Explorer's
// "Copy as path" adds them) and a leading ~ are handled. Returns '' if it isn't a full path.
function normalizeFolder(input) {
  if (typeof input !== 'string') return '';
  let p = input.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  if (/^~(?=$|[\\/])/.test(p)) p = os.homedir() + p.slice(1);
  if (!p || p.includes('\0') || !path.isAbsolute(p)) return '';
  if (process.platform === 'win32' && /^[\\/](?![\\/])/.test(p)) return ''; // "\foo" has no drive letter
  return path.resolve(p);
}

const samePath = (a, b) => {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

function configFromEnv(env = process.env, settings = {}) {
  const num = (v, d) => (v != null && v !== '' && Number.isFinite(+v) ? +v : d);
  const chosen = normalizeFolder(settings.folder);
  const dataDir = path.resolve(env.DATA_DIR || chosen || DEFAULT_DATA_DIR);
  return {
    port: num(env.PORT, 5173),
    host: env.HOST || '127.0.0.1',
    dataDir,
    // Only the default location takes over the resume from the old project-folder location.
    // A folder chosen with DATA_DIR / DATA_FILE (for example a test or demo folder) starts empty.
    defaultLocation: !env.DATA_DIR && !env.DATA_FILE && !chosen,
    // Set by the environment: the app shows the folder but can't change it.
    locationFromEnv: !!(env.DATA_DIR || env.DATA_FILE || env.BACKUP_DIR),
    settingsFile: path.resolve(env.SETTINGS_FILE || DEFAULT_SETTINGS_FILE),
    dataFile: path.resolve(env.DATA_FILE || path.join(dataDir, DATA_NAME)),
    backupDir: path.resolve(env.BACKUP_DIR || path.join(dataDir, 'backups')),
    backupKeep: Math.max(0, Math.floor(num(env.BACKUP_KEEP, 20))),
    backupEveryMs: Math.max(0, num(env.BACKUP_EVERY, 10)) * 60 * 1000,
    quiet: env.LOG === 'quiet',
    browser: findBrowser(env),
  };
}

// The host name a request was addressed to, without the port.
function hostnameOf(value) {
  if (!value) return '';
  try {
    return new URL(`http://${value}`).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

// Only requests addressed to this machine by name are served. This blocks DNS-rebinding
// attacks, where another website points its own domain at 127.0.0.1 to read your resume.
const isLocalHost = (req) => LOCAL_HOSTS.has(hostnameOf(req.headers.host));

// Only the app itself may write: it sends a custom header (which other websites can't send
// to this server without a CORS preflight it never approves) from a local origin.
function isLocalApp(req) {
  if (req.headers['x-resume-builder'] !== '1') return false;
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch (e) {
    return false;
  }
}

function createServer(options = {}) {
  // No settings file unless one is passed, so a server made by the tests never touches the real one.
  const cfg = { ...configFromEnv({}), settingsFile: null, ...options };
  const log = (...a) => { if (!cfg.quiet) console.log(new Date().toISOString(), ...a); };
  const logError = (...a) => console.error(new Date().toISOString(), ...a);

  // Saves are written one at a time, so two quick saves can never interleave on disk.
  let writeChain = Promise.resolve();
  const lastBackupAt = new Map(); // resume id -> time of its last backup

  function send(res, code, body = '', type = 'application/json; charset=utf-8', extra = {}) {
    if (res.headersSent) return;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extra });
    res.end(res.req && res.req.method === 'HEAD' ? undefined : buf);
  }
  const sendJson = (res, code, obj) => send(res, code, JSON.stringify(obj));

  // Where each resume lives: main is DATA_FILE, the others sit in resumes/ next to it.
  const resumesDir = () => path.join(path.dirname(cfg.dataFile), 'resumes');
  const deletedDir = () => path.join(resumesDir(), 'deleted');
  const fileFor = (id) => (id === MAIN_ID ? cfg.dataFile : path.join(resumesDir(), `${id}.json`));
  // Backups: resume-data-<time>.json for main (as before), <id>-<time>.json for the others.
  const backupPrefix = (id) => (id === MAIN_ID ? 'resume-data-' : `${id}-`);
  const backupRe = (id) => new RegExp(`^${backupPrefix(id)}\\d{4}-\\d\\d-\\d\\dT.*\\.json$`);

  async function readStored(id = MAIN_ID) {
    try {
      return await fsp.readFile(fileFor(id), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  // Keep a copy of the previous save now and then, and prune old copies.
  async function backupPrevious(id) {
    if (!cfg.backupKeep || Date.now() - (lastBackupAt.get(id) || 0) < cfg.backupEveryMs) return;
    const file = fileFor(id);
    try {
      await fsp.access(file);
    } catch (e) {
      return; // nothing saved yet
    }
    await fsp.mkdir(cfg.backupDir, { recursive: true });
    await fsp.copyFile(file, path.join(cfg.backupDir, `${backupPrefix(id)}${stampNow()}.json`));
    lastBackupAt.set(id, Date.now());
    const re = backupRe(id);
    const old = (await fsp.readdir(cfg.backupDir)).filter((f) => re.test(f)).sort();
    await Promise.all(old.slice(0, Math.max(0, old.length - cfg.backupKeep)).map((f) => fsp.unlink(path.join(cfg.backupDir, f))));
  }

  async function writeResume(id, data) {
    const text = await readStored(id);
    if (text) {
      try {
        const cur = JSON.parse(text);
        // Never let an older copy (for example a stale tab) overwrite a newer one.
        if (Number.isFinite(cur.savedAt) && cur.savedAt > data.savedAt) return { conflict: text };
      } catch (e) { /* unreadable file: replace it */ }
    }
    await backupPrevious(id).catch((e) => logError('Backup failed:', e.message));
    const file = fileFor(id);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data));
    await fsp.rename(tmp, file); // atomic: the file is never half-written
    return { ok: true };
  }

  // The ids of the resumes that exist: main (if saved) and every resumes/<id>.json.
  async function listIds() {
    const ids = [];
    try { await fsp.access(cfg.dataFile); ids.push(MAIN_ID); } catch (e) { /* main not saved */ }
    let names = [];
    try { names = await fsp.readdir(resumesDir()); } catch (e) { /* no other resumes */ }
    for (const f of names) {
      const m = /^([a-z0-9]{4,32})\.json$/.exec(f);
      if (m && m[1] !== MAIN_ID) ids.push(m[1]);
    }
    return ids;
  }

  // Name, last save and size of every resume, plus the ids that were deleted (so the app can
  // forget its own copies of them instead of bringing them back).
  async function handleList(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    await writeChain.catch(() => {});
    const resumes = [];
    for (const id of await listIds()) {
      let name = '';
      let savedAt = 0;
      let size = 0;
      try {
        const text = await readStored(id);
        if (text == null) continue;
        size = Buffer.byteLength(text);
        const data = JSON.parse(text);
        const s = data.state || {};
        name = String((s.meta && s.meta.name) || (s.header && s.header.name) || '').slice(0, 200);
        savedAt = Number.isFinite(data.savedAt) ? data.savedAt : 0;
      } catch (e) { /* unreadable: still listed, so it can be opened or deleted */ }
      resumes.push({ id, name: name || 'Untitled resume', savedAt, size });
    }
    const live = new Set(resumes.map((r) => r.id));
    let deleted = [];
    try {
      deleted = [...new Set((await fsp.readdir(deletedDir()))
        .map((f) => /^([a-z0-9]{4,32})-\d{4}-/.exec(f))
        .filter((m) => m && !live.has(m[1]))
        .map((m) => m[1]))];
    } catch (e) { /* nothing deleted yet */ }
    resumes.sort((a, b) => b.savedAt - a.savedAt);
    return sendJson(res, 200, { resumes, deleted });
  }

  // Delete a resume: its file moves to resumes/deleted (never erased). The last one can't be deleted.
  async function deleteResume(id) {
    return (writeChain = writeChain.catch(() => {}).then(async () => {
      const ids = await listIds();
      if (!ids.includes(id)) return { status: 404, body: { error: 'not-found', message: 'That resume no longer exists.' } };
      if (ids.length <= 1) return { status: 409, body: { error: 'last', message: "You can't delete your only resume." } };
      await fsp.mkdir(deletedDir(), { recursive: true });
      const to = path.join(deletedDir(), `${id}-${stampNow()}.json`);
      await fsp.rename(fileFor(id), to);
      lastBackupAt.delete(id);
      return { status: 200, body: { ok: true, keptAt: to } };
    }));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error('too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function validResume(data) {
    if (!data || typeof data !== 'object') return 'not an object';
    if (!Number.isFinite(data.savedAt) || data.savedAt <= 0) return 'missing savedAt';
    if (data.savedAt > Date.now() + MAX_FUTURE_MS) return 'savedAt is in the future';
    const s = data.state;
    if (!s || typeof s !== 'object' || !Array.isArray(s.sections)) return 'missing state.sections';
    if (s.header != null && typeof s.header !== 'object') return 'invalid header';
    return '';
  }

  async function handleResume(req, res, url) {
    const id = resumeIdOf(url.searchParams.get('id'));
    if (!id) return sendJson(res, 400, { error: 'bad-id' });
    if (req.method === 'GET' || req.method === 'HEAD') {
      const text = await readStored(id);
      return text == null ? send(res, 204) : send(res, 200, text);
    }
    if (req.method === 'DELETE') {
      if (!isLocalApp(req)) return sendJson(res, 403, { error: 'forbidden' });
      const result = await deleteResume(id);
      if (result.status === 200) log('Deleted resume', id, '->', result.body.keptAt);
      return sendJson(res, result.status, result.body);
    }
    if (req.method !== 'PUT' && req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (!isLocalApp(req)) return sendJson(res, 403, { error: 'forbidden' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { error: 'expected application/json' });

    let data;
    try {
      data = JSON.parse(await readBody(req));
    } catch (e) {
      if (e.status === 413) return sendJson(res, 413, { error: 'too large' });
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const problem = validResume(data);
    if (problem) return sendJson(res, 400, { error: `not a resume: ${problem}` });

    const result = await (writeChain = writeChain.catch(() => {}).then(() => writeResume(id, data)));
    if (result.conflict) return send(res, 409, result.conflict);
    log('Saved resume', id === MAIN_ID ? '' : id, `(${data.state.sections.length} sections)`);
    return sendJson(res, 200, { ok: true });
  }

  async function handleInfo(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    const file = fileFor(resumeIdOf(url.searchParams.get('id')) || MAIN_ID);
    let st = null;
    try {
      st = await fsp.stat(file);
    } catch (e) { /* not saved yet */ }
    return sendJson(res, 200, {
      file, folder: path.dirname(cfg.dataFile), defaultFolder: DEFAULT_DATA_DIR,
      canChangeFolder: !cfg.locationFromEnv, exists: !!st, size: st ? st.size : 0, modified: st ? st.mtimeMs : null,
    });
  }

  // Move the resume to a folder the user picked in the app. The current resume is copied there,
  // and from then on saves, backups and PDF copies go there. Nothing in the old folder is deleted.
  // A resume already in the new folder is kept, renamed, never overwritten.
  async function handleLocation(req, res) {
    if (req.method !== 'POST' && req.method !== 'PUT') return sendJson(res, 405, { error: 'method not allowed' });
    if (!isLocalApp(req)) return sendJson(res, 403, { error: 'forbidden' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { error: 'expected application/json' });
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      return sendJson(res, e.status === 413 ? 413 : 400, { error: 'invalid json' });
    }
    if (cfg.locationFromEnv) {
      return sendJson(res, 409, { error: 'set-by-env', message: "The save folder is set by DATA_DIR, DATA_FILE or BACKUP_DIR when the server starts, so it can't be changed here." });
    }
    const folder = normalizeFolder(body && body.folder);
    if (!folder) {
      const example = process.platform === 'win32' ? 'D:\\Documents\\Resume' : '~/Documents/Resume';
      return sendJson(res, 400, { error: 'bad-path', message: `Enter a full folder path, such as ${example}.` });
    }

    // Make sure the folder exists and can really be written (Windows permission checks can be wrong).
    try {
      await fsp.mkdir(folder, { recursive: true });
      if (!(await fsp.stat(folder)).isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
      const probe = path.join(folder, `.resume-builder-${process.pid}.tmp`);
      await fsp.writeFile(probe, '');
      await fsp.unlink(probe);
    } catch (e) {
      const reasons = { ENOTDIR: 'that is a file, not a folder', EEXIST: 'that is a file, not a folder', EACCES: 'permission denied', EPERM: 'permission denied', ENOENT: "that drive or path doesn't exist", EROFS: 'it is read-only' };
      return sendJson(res, 400, { error: 'unwritable', message: `Can't save to ${folder}: ${reasons[e.code] || e.code || e.message}.` });
    }

    const result = await (writeChain = writeChain.catch(() => {}).then(async () => {
      const from = cfg.dataFile;
      const to = path.join(folder, DATA_NAME);
      let kept = null;
      if (!samePath(from, to)) {
        // Copy one resume file over; a different file already at the target is kept under a new name.
        const copyOver = async (text, target, keptName) => {
          let existing = null;
          try { existing = await fsp.readFile(target, 'utf8'); } catch (e) { /* none there */ }
          let keptAs = null;
          if (existing != null && existing !== text) {
            keptAs = path.join(path.dirname(target), keptName);
            await fsp.rename(target, keptAs);
          }
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await fsp.writeFile(`${target}.${process.pid}.tmp`, text);
          await fsp.rename(`${target}.${process.pid}.tmp`, target);
          return keptAs;
        };
        const stamp = stampNow();
        const text = await readStored(MAIN_ID);
        if (text != null) kept = await copyOver(text, to, `resume-data.before-${stamp}.json`);
        // The other resumes move too (resumes/<id>.json).
        for (const id of (await listIds()).filter((x) => x !== MAIN_ID)) {
          const other = await readStored(id);
          if (other != null) await copyOver(other, path.join(folder, 'resumes', `${id}.json`), `${id}.before-${stamp}.json`);
        }
        cfg.dataFile = to;
        cfg.backupDir = path.join(folder, 'backups');
        cfg.defaultLocation = false;
        lastBackupAt.clear();
      }
      let remembered = !!cfg.settingsFile;
      if (cfg.settingsFile) {
        try {
          const settings = readSettings(cfg.settingsFile);
          if (samePath(folder, DEFAULT_DATA_DIR)) delete settings.folder;
          else settings.folder = folder;
          await fsp.writeFile(cfg.settingsFile, JSON.stringify(settings, null, 2));
        } catch (e) {
          remembered = false;
          logError('Could not remember the save folder:', e.message);
        }
      }
      return { from, kept, remembered };
    }));
    log('Save folder changed to', folder);
    return sendJson(res, 200, {
      ok: true, folder, file: cfg.dataFile, previousFile: result.from, keptExisting: result.kept, remembered: result.remembered,
    });
  }

  // Export the saved resume as a PDF: a headless browser opens the app in its print-ready mode
  // (?pdf=1) and prints it. Hyperlinks (phone, email, LinkedIn, website) stay clickable.
  // A copy is kept next to the resume, and the file is sent back for download.
  let pdfBusy = false;
  async function handlePdf(req, res) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (!isLocalApp(req)) return sendJson(res, 403, { error: 'forbidden' });
    if (!cfg.browser) return sendJson(res, 501, { error: 'no-browser', message: 'Install Google Chrome or Microsoft Edge, or set CHROME_PATH, to export PDFs.' });
    if (pdfBusy) return sendJson(res, 429, { error: 'busy', message: 'A PDF is already being created.' });
    // The body names the resume to print ({"id": "..."}); none means the main one.
    let id = MAIN_ID;
    try {
      const body = (await readBody(req)).trim();
      if (body) id = resumeIdOf(JSON.parse(body).id);
    } catch (e) {
      return sendJson(res, e.status === 413 ? 413 : 400, { error: 'invalid json' });
    }
    if (!id) return sendJson(res, 400, { error: 'bad-id' });
    pdfBusy = true;
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'resume-pdf-'));
    try {
      await writeChain.catch(() => {}); // render the latest save
      const text = await readStored(id);
      let stored = null;
      try { stored = text ? JSON.parse(text).state : null; } catch (e) { /* render whatever the app shows */ }
      const out = path.join(tmp, 'resume.pdf');
      const url = `http://localhost:${server.address().port}/?pdf=1${id === MAIN_ID ? '' : `&id=${id}`}`;
      const args = [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--disable-sync', '--mute-audio',
        `--user-data-dir=${path.join(tmp, 'profile')}`,
        '--virtual-time-budget=15000', '--no-pdf-header-footer',
        `--print-to-pdf=${out}`, url,
      ];
      await new Promise((resolve) => {
        execFile(cfg.browser, args, { timeout: PDF_TIMEOUT_MS, windowsHide: true }, () => resolve());
      });
      let pdf;
      try {
        pdf = await fsp.readFile(out);
      } catch (e) {
        logError('PDF export failed: the browser produced no file.');
        return sendJson(res, 500, { error: 'pdf-failed', message: 'The PDF could not be created.' });
      }
      if (pdf.subarray(0, 5).toString() !== '%PDF-') return sendJson(res, 500, { error: 'pdf-failed', message: 'The PDF could not be created.' });

      const name = pdfFileName(stored);
      const savedTo = path.join(path.dirname(cfg.dataFile), name);
      try {
        await fsp.writeFile(`${savedTo}.${process.pid}.tmp`, pdf);
        await fsp.rename(`${savedTo}.${process.pid}.tmp`, savedTo);
      } catch (e) {
        logError('Could not keep a copy of the PDF:', e.message); // still send it for download
      }
      log('Exported PDF', savedTo);
      return send(res, 200, pdf, 'application/pdf', {
        'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Saved-To': encodeURIComponent(savedTo),
      });
    } finally {
      pdfBusy = false;
      fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function handleStatic(req, res, pathname) {
    if (pathname === '/favicon.ico') return send(res, 204);
    const entry = STATIC[pathname];
    if (!entry) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' });
    const file = path.join(ROOT, entry.file);
    const st = await fsp.stat(file);
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = { ETag: etag, 'Cache-Control': 'no-cache' }; // always revalidate, so edits show on refresh
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...SECURITY_HEADERS, ...headers });
      return res.end();
    }
    return send(res, 200, await fsp.readFile(file), entry.type, headers);
  }

  const server = http.createServer(async (req, res) => {
    res.req = req;
    try {
      if (!isLocalHost(req)) return send(res, 421, 'This server only answers requests for localhost.', 'text/plain; charset=utf-8');
      let pathname;
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
        pathname = decodeURIComponent(url.pathname);
      } catch (e) {
        return send(res, 400, 'Bad request', 'text/plain; charset=utf-8');
      }
      if (pathname === '/api/resume') return await handleResume(req, res, url);
      if (pathname === '/api/resumes') return await handleList(req, res);
      if (pathname === '/api/info') return await handleInfo(req, res, url);
      if (pathname === '/api/pdf') return await handlePdf(req, res);
      if (pathname === '/api/location') return await handleLocation(req, res);
      if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
      return await handleStatic(req, res, pathname);
    } catch (e) {
      logError(`${req.method} ${req.url} failed:`, e.stack || e.message);
      return sendJson(res, 500, { error: 'server error' });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  // Lets shutdown wait for a save that is still being written.
  server.flushWrites = () => writeChain.catch(() => {});
  server.config = cfg;
  return server;
}

// Make sure the data folder can be written. If it can't (no such drive, no permission),
// fall back to the project folder so saving still works, and say so loudly.
function ensureDataLocation(cfg) {
  try {
    fs.mkdirSync(path.dirname(cfg.dataFile), { recursive: true });
    fs.accessSync(path.dirname(cfg.dataFile), fs.constants.W_OK);
    return cfg;
  } catch (e) {
    console.error(`Cannot use ${path.dirname(cfg.dataFile)} (${e.code || e.message}). Saving to the project folder instead.`);
    return { ...cfg, dataFile: LEGACY_DATA_FILE, backupDir: LEGACY_BACKUP_DIR };
  }
}

// One-time move from the old location: if the new folder has no resume yet but the project
// folder does, copy the resume and its backups over. The old copies are left in place.
function migrateLegacyData(cfg) {
  if (!cfg.defaultLocation || cfg.dataFile === LEGACY_DATA_FILE || fs.existsSync(cfg.dataFile) || !fs.existsSync(LEGACY_DATA_FILE)) return;
  try {
    fs.copyFileSync(LEGACY_DATA_FILE, cfg.dataFile, fs.constants.COPYFILE_EXCL);
    let n = 0;
    if (fs.existsSync(LEGACY_BACKUP_DIR) && cfg.backupDir !== LEGACY_BACKUP_DIR) {
      fs.mkdirSync(cfg.backupDir, { recursive: true });
      for (const f of fs.readdirSync(LEGACY_BACKUP_DIR).filter((x) => /^resume-data-.*\.json$/.test(x))) {
        const to = path.join(cfg.backupDir, f);
        if (!fs.existsSync(to)) { fs.copyFileSync(path.join(LEGACY_BACKUP_DIR, f), to); n++; }
      }
    }
    console.log(`Copied your resume${n ? ` and ${n} backup(s)` : ''} from the project folder to ${path.dirname(cfg.dataFile)}.`);
    console.log('The old copies in the project folder are no longer used; you can delete them.');
  } catch (e) {
    console.error('Could not copy your resume from the project folder:', e.message);
  }
}

function start() {
  const settingsFile = path.resolve(process.env.SETTINGS_FILE || DEFAULT_SETTINGS_FILE);
  const cfg = ensureDataLocation(configFromEnv(process.env, readSettings(settingsFile)));
  migrateLegacyData(cfg);
  const server = createServer(cfg);
  if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
    console.warn(`Warning: listening on ${cfg.host}. The resume holds personal data and the app has no login; keep it on 127.0.0.1 unless you know you need otherwise.`);
  }
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`Port ${cfg.port} is already in use. Is the Resume Builder already running? Set PORT to use another port.`);
    else console.error('Server error:', e.message);
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    console.log(`Resume Builder running at http://localhost:${cfg.port}`);
    console.log(`Saving to ${cfg.dataFile}${cfg.backupKeep ? ` (backups in ${cfg.backupDir})` : ''}`);
    console.log(cfg.browser ? `PDF export uses ${cfg.browser}` : 'PDF export: no Chrome or Edge found, so Download PDF falls back to the print window.');
  });

  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received, finishing saves and shutting down...`);
    server.close();
    server.flushWrites().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

module.exports = { createServer, configFromEnv, findBrowser, pdfFileName, normalizeFolder, readSettings, SECURITY_HEADERS };

if (require.main === module) start();
