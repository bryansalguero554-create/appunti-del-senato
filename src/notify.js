// Notifiche agli utenti: compaiono nella campanella del sito e, su chi le ha attivate, anche come
// notifiche push del telefono o del computer (Web Push, gratuito, senza servizi esterni da configurare).
import webpush from 'web-push';
import { db, getSetting, setSetting } from './db.js';
import { config } from './config.js';

db.exec(`
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
`);

const KEEP_PER_USER = 100;
const KEEP_DAYS = 60;

// Chiavi VAPID: create una volta sola e salvate nel database (che è copiato anche nel Drive),
// così le notifiche push continuano a funzionare dopo ogni riavvio del server.
function vapidKeys() {
  let publicKey = getSetting('vapid_public');
  let privateKey = getSetting('vapid_private');
  if (!publicKey || !privateKey) {
    ({ publicKey, privateKey } = webpush.generateVAPIDKeys());
    setSetting('vapid_public', publicKey);
    setSetting('vapid_private', privateKey);
  }
  return { publicKey, privateKey };
}

let vapidReady = false;
function setupVapid() {
  if (vapidReady) return;
  const { publicKey, privateKey } = vapidKeys();
  webpush.setVapidDetails(`mailto:${config.contactEmail || config.ownerEmail || 'noreply@example.com'}`, publicKey, privateKey);
  vapidReady = true;
}

export function pushPublicKey() {
  return vapidKeys().publicKey;
}

export function saveSubscription(userId, sub) {
  const endpoint = String(sub?.endpoint || '');
  const p256dh = String(sub?.keys?.p256dh || '');
  const auth = String(sub?.keys?.auth || '');
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) {
    return false;
  }
  db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
              ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`)
    .run(userId, endpoint, p256dh, auth);
  return true;
}

export function removeSubscription(userId, endpoint) {
  db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, String(endpoint || ''));
}

/** Dice se questo dispositivo (endpoint) riceve già le notifiche push dell'utente. */
export function hasSubscription(userId, endpoint) {
  return Boolean(db.prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').get(userId, String(endpoint || '')));
}

async function sendPush(userIds, payload) {
  if (!userIds.length) return;
  let subs;
  try {
    setupVapid();
    subs = db.prepare(`SELECT * FROM push_subscriptions WHERE user_id IN (${userIds.map(() => '?').join(',')})`).all(...userIds);
  } catch (err) {
    console.error('[Notifiche] push non disponibili:', err.message);
    return;
  }
  const body = JSON.stringify(payload);
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, { TTL: 24 * 3600, urgency: 'normal' });
    } catch (err) {
      // iscrizione scaduta o revocata dal dispositivo: si elimina
      if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
      else console.warn('[Notifiche] invio push non riuscito:', err.statusCode || err.message);
    }
  }));
}

/**
 * Crea una notifica per ciascun utente indicato e la invia anche come push.
 * kind: 'note' (nuovo appunto), 'quiz', 'map'. url: percorso dell'app (es. "#/appunto/3").
 */
export function notify(userIds, { kind, title, body = '', url = '#/' }) {
  const ids = [...new Set(userIds.map(Number).filter(Boolean))];
  if (!ids.length) return;
  const insert = db.prepare('INSERT INTO notifications (user_id, kind, title, body, url) VALUES (?, ?, ?, ?, ?)');
  const t = String(title).slice(0, 200);
  const b = String(body).slice(0, 500);
  const u = String(url).slice(0, 300);
  db.exec('BEGIN');
  try {
    for (const id of ids) insert.run(id, kind, t, b, u);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    console.error('[Notifiche]', err.message);
    return;
  }
  prune(ids);
  sendPush(ids, { title: t, body: b, url: u, tag: `${kind}-${Date.now()}` }).catch(() => {});
}

function prune(userIds) {
  db.prepare(`DELETE FROM notifications WHERE created_at < datetime('now', '-${KEEP_DAYS} days')`).run();
  const del = db.prepare(`DELETE FROM notifications WHERE user_id = ? AND id NOT IN
                          (SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ${KEEP_PER_USER})`);
  for (const id of userIds) del.run(id, id);
}

/** Tutti gli utenti attivi tranne quello indicato (chi ha caricato non riceve la propria notifica). */
export function everyoneExcept(userId) {
  return db.prepare('SELECT id FROM users WHERE banned = 0 AND id != ?').all(userId ?? 0).map((r) => r.id);
}

/** Avvisa tutti che sono stati caricati nuovi appunti in un argomento. */
export function notifyNewNotes({ noteIds, uploaderId }) {
  if (!noteIds.length) return;
  const first = db.prepare(`SELECT n.id, n.title, t.id AS topic_id, t.name AS topic_name, s.name AS subject_name, s.icon, u.name AS author
                            FROM notes n JOIN topics t ON t.id = n.topic_id JOIN subjects s ON s.id = t.subject_id
                            LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?`).get(noteIds[0]);
  if (!first) return;
  const where = `${first.subject_name} › ${first.topic_name}`;
  const who = first.author ? `${first.author} ha caricato` : 'Caricato';
  notify(everyoneExcept(uploaderId), noteIds.length === 1
    ? { kind: 'note', title: `${first.icon} Nuovo appunto: ${first.title}`, body: `${who} in ${where}`, url: `#/appunto/${first.id}` }
    : { kind: 'note', title: `${first.icon} ${noteIds.length} nuovi appunti in ${first.topic_name}`, body: `${who} in ${where}`, url: `#/argomento/${first.topic_id}` });
}

export function unreadCount(userId) {
  return db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;
}

export function listNotifications(userId, limit = 30) {
  return db.prepare('SELECT id, kind, title, body, url, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, limit);
}

export function markRead(userId, ids) {
  if (Array.isArray(ids) && ids.length) {
    const clean = ids.map(Number).filter(Boolean).slice(0, 200);
    if (!clean.length) return;
    db.prepare(`UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL AND id IN (${clean.map(() => '?').join(',')})`)
      .run(userId, ...clean);
  } else {
    db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(userId);
  }
}
