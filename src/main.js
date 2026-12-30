import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import compression from 'compression';
import { config } from './config.js';
import { getSetting } from './db.js';
import { loadSession, checkOrigin, ensureOwner, clientIp, parseCookies } from './auth.js';
import { ping, leave } from './presence.js';
import authRoutes from './routes/auth.js';
import contentRoutes from './routes/content.js';
import quizRoutes from './routes/quizzes.js';
import aiRoutes from './routes/ai.js';
import mapRoutes from './routes/maps.js';
import adminRoutes from './routes/admin.js';
import notificationRoutes from './routes/notifications.js';
import studioRoutes from './routes/studio.js';
import { unreadCount } from './notify.js';
import { adminDrive, driveCallback } from './routes/drive.js';
import { startAutoSync } from './sync.js';
import { seedDefaultSubjects } from './seed.js';
import { scheduleBackup, startBackups } from './backup.js';
import { startKeepAlive } from './keepalive.js';

const app = express();
if (config.trustProxy) app.set('trust proxy', 1);
app.disable('x-powered-by');

// Compressione gzip: pagine e script arrivano molto più leggeri. Le risposte dell'AI sono escluse
// perché arrivano a pezzi (streaming) e la compressione le tratterrebbe fino alla fine.
app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/ai/') && compression.filter(req, res) }));

app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=()');
  // In produzione (HTTPS) il browser ricorda di usare sempre HTTPS per questo sito.
  if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

app.use(express.json({ limit: '1mb' }));

// Ogni modifica andata a buon fine fa partire (con un piccolo ritardo) la copia del database sul Drive.
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.path !== '/presence') {
    res.on('finish', () => { if (res.statusCode < 400) scheduleBackup(); });
  }
  next();
});
app.use(checkOrigin);
app.use(loadSession);

// version: il commit pubblicato (Render lo fornisce in RENDER_GIT_COMMIT), utile per sapere se un aggiornamento è online
app.get('/api/health', (req, res) => res.json({ ok: true, version: (process.env.RENDER_GIT_COMMIT || 'locale').slice(0, 7) }));

// Presenza in tempo reale: ogni pagina aperta invia un ping periodico.
app.post('/api/presence', (req, res) => {
  const visitorId = String(req.body?.visitorId || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64)
    || crypto.createHash('sha256').update(clientIp(req) + (req.get('user-agent') || '')).digest('hex').slice(0, 16);
  const key = req.session ? `s:${req.session.id}:${visitorId}` : `v:${visitorId}`;
  if (req.body?.leaving) {
    leave(key);
  } else {
    // dopo l'accesso lo stesso visitatore non va più contato come ospite
    if (req.session) leave(`v:${visitorId}`);
    ping({
      key,
      user: req.user,
      sessionId: req.session?.id,
      ip: clientIp(req),
      userAgent: String(req.get('user-agent') || '').slice(0, 300),
      path: req.body?.path,
      title: req.body?.title,
    });
  }
  // se la sessione è stata revocata dal proprietario, il client lo scopre qui
  const hadCookie = Boolean(parseCookies(req.headers.cookie).sid);
  res.json({ ok: true, loggedIn: Boolean(req.user), sessionLost: hadCookie && !req.user, unread: req.user ? unreadCount(req.user.id) : 0 });
});

app.use('/api/auth', authRoutes);
app.use('/api/quizzes', quizRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/maps', mapRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/studio', studioRoutes);
app.use('/api/admin/drive', adminDrive);
app.use('/api/admin', adminRoutes);
app.use('/api/drive', driveCallback);
app.use('/api', contentRoutes);

app.use('/api', (req, res) => res.status(404).json({ error: 'Risorsa non trovata.' }));

// Librerie per le anteprime nel browser, servite direttamente dai pacchetti npm.
const vendor = {
  'marked.js': 'marked/lib/marked.umd.js',
  'purify.js': 'dompurify/dist/purify.min.js',
  'mammoth.js': 'mammoth/mammoth.browser.min.js',
  'pdf.mjs': 'pdfjs-dist/build/pdf.min.mjs',
  'pdf.worker.mjs': 'pdfjs-dist/build/pdf.worker.min.mjs',
};
app.use('/vendor/katex', express.static(path.join(config.root, 'node_modules', 'katex', 'dist'), { maxAge: '1d' }));
app.get('/vendor/:file', (req, res, next) => {
  const rel = vendor[req.params.file];
  if (!rel) return next();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(config.root, 'node_modules', rel));
});

// Pagine pubbliche richieste da Google per il collegamento al Drive (privacy e termini di servizio).
const legalPages = { '/privacy': ['privacy.html', 'Informativa sulla privacy'], '/termini': ['termini.html', 'Termini di servizio'] };
app.get(Object.keys(legalPages), (req, res) => {
  const [file, title] = legalPages[req.path];
  const read = (name) => fs.readFileSync(path.join(config.root, 'public', 'legal', name), 'utf8');
  const escape = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const values = {
    TITLE: title,
    SITE_NAME: escape(getSetting('site_name') || 'Appunti del Senato'),
    CONTACT_EMAIL: escape(config.contactEmail),
    UPDATED: '14 ottobre 2026',
  };
  const html = read('layout.html').replace('{{CONTENT}}', read(file)).replace(/\{\{(\w+)\}\}/g, (m, k) => values[k] ?? m);
  res.type('html').send(html);
});
app.use('/legal', (req, res, next) => res.status(404).sendFile(path.join(config.root, 'public', '404.html')));

// Service worker: riceve l'elenco dei file del sito e una versione calcolata dal loro contenuto.
// A ogni aggiornamento del sito la versione cambia: l'app scarica tutti i file nuovi insieme e
// fino ad allora si apre all'istante con quelli già salvati sul dispositivo.
const swScript = (() => {
  const pub = path.join(config.root, 'public');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = [
    ...walk(path.join(pub, 'js')),
    ...['styles.css', 'index.html', 'offline.html', 'manifest.webmanifest'].map((f) => path.join(pub, f)),
    ...['icon-64.png', 'icon-192.png', 'icon-dark-64.png', 'icon-dark-192.png', 'apple-touch-icon.png', 'favicon.svg', 'ai-64.png', 'ai-256.png']
      .map((f) => path.join(pub, 'icons', f)),
  ].filter((f) => fs.existsSync(f));
  const hash = crypto.createHash('sha1');
  for (const f of files) hash.update(f).update(fs.readFileSync(f));
  const version = hash.digest('hex').slice(0, 10);
  const urls = files.map((f) => `/${path.relative(pub, f).split(path.sep).join('/')}`)
    .map((u) => (u === '/index.html' ? '/' : u))
    .concat(['/vendor/marked.js', '/vendor/purify.js']);
  return fs.readFileSync(path.join(pub, 'sw.js'), 'utf8')
    .replace("'__VERSION__'", JSON.stringify(version))
    .replace("'__SHELL__'", JSON.stringify(urls));
})();
// Il service worker non va mai messo in cache dal browser, così gli aggiornamenti arrivano subito.
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/javascript').send(swScript);
});
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.sendFile(path.join(config.root, 'public', 'manifest.webmanifest'));
});

app.use(express.static(path.join(config.root, 'public'), { index: 'index.html' }));
// L'app usa URL con "#": qualsiasi altro percorso non esiste e mostra la pagina 404 personalizzata.
app.use((req, res) => res.status(404).sendFile(path.join(config.root, 'public', '404.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return res.end();
  res.status(err.status || 500).json({ error: err.expose ? err.message : 'Errore interno del server.' });
});

await ensureOwner();
seedDefaultSubjects();
startAutoSync();
startBackups();
scheduleBackup();
startKeepAlive();
app.listen(config.port, () => {
  console.log(`📚 Sito di studio avviato su http://localhost:${config.port}`);
  if (!config.aiEnabled) console.log('ℹ️  Assistente AI disattivato: imposta GEMINI_API_KEY (gratuita) per attivarlo.');
  else console.log(`🤖 Assistente AI attivo con ${config.aiProvider === 'gemini' ? 'Google Gemini' : 'Claude'}.`);
  if (!config.googleClientId) console.log('ℹ️  Sincronizzazione Google Drive disattivata: imposta GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.');
});
