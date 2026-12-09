// Campanella delle notifiche (nuovi appunti, quiz e mappe pronti) e notifiche push sul dispositivo.
import { $, api, esc, toast, toastError, timeAgo, isIOS } from './util.js';
import { isStandalone } from './install.js';

let unread = 0;
let open = false;

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function setBadge(n) {
  unread = n;
  const badge = $('#notif-badge');
  badge.hidden = !n;
  badge.textContent = n > 99 ? '99+' : String(n);
  $('#notif-btn').setAttribute('aria-label', n ? `Notifiche (${n} da leggere)` : 'Notifiche');
}

/** Chiamata a ogni "ping" di presenza: aggiorna il numero e avvisa se è arrivato qualcosa di nuovo. */
export async function updateUnread(n) {
  if (typeof n !== 'number' || n === unread) return;
  const grew = n > unread;
  setBadge(n);
  if (open) return renderList();
  if (grew) {
    try {
      const { notifications } = await api('/notifications');
      const latest = notifications.find((x) => !x.read_at);
      if (latest) toast(latest.title);
    } catch { /* si vedrà aprendo la campanella */ }
  }
}

function itemHtml(n) {
  return `<a class="notif-item ${n.read_at ? '' : 'unread'}" href="${esc(n.url || '#/')}" data-id="${n.id}">
    <div class="notif-title">${esc(n.title)}</div>
    ${n.body ? `<div class="notif-body">${esc(n.body)}</div>` : ''}
    <div class="notif-time">${esc(timeAgo(n.created_at))}</div>
  </a>`;
}

async function renderList() {
  const list = $('#notif-list');
  try {
    const { notifications } = await api('/notifications');
    list.innerHTML = notifications.length
      ? notifications.map(itemHtml).join('')
      : '<div class="notif-empty">Nessuna notifica.<br><span class="muted small">Qui vedrai i nuovi appunti e i quiz o le mappe preparati per te dall\'AI.</span></div>';
    if (notifications.some((x) => !x.read_at)) {
      const res = await api('/notifications/read', { method: 'POST', body: {} });
      setBadge(res.unread);
    }
  } catch (err) {
    list.innerHTML = `<div class="notif-empty">${esc(err.message)}</div>`;
  }
}

function openPanel() {
  open = true;
  $('#notif-panel').hidden = false;
  $('#notif-btn').setAttribute('aria-expanded', 'true');
  $('#notif-list').innerHTML = '<div class="notif-empty muted small">Caricamento…</div>';
  renderList();
  renderPushControls();
}

function closePanel() {
  open = false;
  $('#notif-panel').hidden = true;
  $('#notif-btn').setAttribute('aria-expanded', 'false');
  // le notifiche appena lette perdono l'evidenziazione alla prossima apertura
}

// ---------- Notifiche push ----------

function keyToBytes(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function enablePush() {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    toast('Notifiche non consentite: puoi attivarle dalle impostazioni del browser.', 'error');
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await api('/notifications/push');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(publicKey) });
  await api('/notifications/push', { method: 'POST', body: { subscription: sub.toJSON() } });
  toast('Notifiche attivate su questo dispositivo.');
}

/** 'on' = questo dispositivo riceve le notifiche, 'off' = si possono attivare, 'unavailable' = non possibile. */
export async function pushStatus() {
  if (!pushSupported() || Notification.permission === 'denied') return 'unavailable';
  if (Notification.permission !== 'granted') return 'off';
  try {
    const sub = await currentSubscription();
    if (!sub) return 'off';
    return (await api(`/notifications/push?endpoint=${encodeURIComponent(sub.endpoint)}`)).subscribed ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

async function disablePush() {
  const sub = await currentSubscription();
  if (sub) {
    await api('/notifications/push', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  toast('Notifiche disattivate su questo dispositivo.');
}

async function renderPushControls() {
  const box = $('#notif-push');
  if (!pushSupported()) {
    box.innerHTML = isIOS && !isStandalone()
      ? '<span class="muted small">📱 Su iPhone e iPad: aggiungi il sito alla schermata Home (Condividi → Aggiungi alla schermata Home) e aprilo da lì per ricevere le notifiche.</span>'
      : '<span class="muted small">Questo browser non supporta le notifiche push.</span>';
    return;
  }
  if (Notification.permission === 'denied') {
    box.innerHTML = '<span class="muted small">🔕 Notifiche bloccate per questo sito: riattivale dalle impostazioni del browser.</span>';
    return;
  }
  const sub = await currentSubscription().catch(() => null);
  let on = false;
  if (sub && Notification.permission === 'granted') {
    try {
      on = (await api(`/notifications/push?endpoint=${encodeURIComponent(sub.endpoint)}`)).subscribed;
    } catch { /* stato sconosciuto */ }
  }
  box.innerHTML = on
    ? '<span class="small">🔔 Notifiche attive su questo dispositivo</span> <button type="button" class="btn btn-ghost btn-sm" data-push="off">Disattiva</button>'
    : '<button type="button" class="btn btn-primary btn-sm" data-push="on">🔔 Ricevi le notifiche su questo dispositivo</button>';
}

/**
 * Dopo l'accesso: se su questo dispositivo le notifiche erano già consentite, l'iscrizione viene
 * collegata all'account attuale (es. dopo essere usciti e rientrati, o con un altro utente).
 */
export async function syncPushSubscription() {
  try {
    if (!pushSupported() || Notification.permission !== 'granted') return;
    const sub = await currentSubscription();
    if (sub) await api('/notifications/push', { method: 'POST', body: { subscription: sub.toJSON() } });
  } catch { /* nessun problema: si può riattivare dalla campanella */ }
}

/** All'uscita dall'account il dispositivo smette di ricevere le notifiche di quell'utente. */
export async function forgetDevicePush() {
  try {
    const sub = await currentSubscription();
    if (sub) await api('/notifications/push', { method: 'DELETE', body: { endpoint: sub.endpoint } });
  } catch { /* già disconnesso */ }
}

export function resetNotifications() {
  closePanel();
  setBadge(0);
}

export function initNotifications() {
  $('#notif-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (open) closePanel();
    else openPanel();
  });
  $('#notif-close').addEventListener('click', closePanel);
  document.addEventListener('click', (e) => {
    if (open && !e.target.closest('#notif-panel') && !e.target.closest('#notif-btn')) closePanel();
    if (e.target.closest('.notif-item')) closePanel();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) closePanel(); });
  window.addEventListener('route-change', () => { if (open) closePanel(); });
  $('#notif-push').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-push]');
    if (!btn) return;
    btn.disabled = true;
    try {
      if (btn.dataset.push === 'on') await enablePush();
      else await disablePush();
    } catch (err) {
      toastError(err);
    }
    renderPushControls();
  });
  // clic su una notifica push con l'app già aperta: il service worker chiede di andare alla pagina
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'open-url' && typeof e.data.url === 'string' && e.data.url.startsWith('#/')) location.hash = e.data.url;
  });
}
