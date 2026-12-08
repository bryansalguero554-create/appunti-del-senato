// Funzioni di supporto condivise dal frontend.

export const state = { user: null, site: {}, aiContext: null };

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
/** Iniziale maiuscola solo per la visualizzazione (es. cartelle del Drive scritte in minuscolo). */
export const cap = (s) => { const t = String(s ?? ''); return t.charAt(0).toLocaleUpperCase('it-IT') + t.slice(1); };

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(path, { method = 'GET', body, form, signal } = {}) {
  const opts = { method, signal, headers: {} };
  if (form) opts.body = form;
  else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, opts);
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    if (res.status === 401 && state.user && !path.startsWith('/auth/login')) {
      state.user = null;
      window.dispatchEvent(new Event('session-lost'));
    }
    throw new ApiError(data?.error || `Errore ${res.status}`, res.status);
  }
  return data;
}

// ---------- Copia locale dei contenuti (apertura istantanea) ----------
// Le pagine principali (materie, argomenti, appunti, quiz, mappe) vengono salvate sul dispositivo.
// Se il server risponde in fretta si usa la risposta nuova; altrimenti si mostra subito la copia
// salvata e quella nuova arriva in sottofondo per la volta successiva. Ogni modifica la azzera.
const CACHE_KEY = 'appunti-cache-v1';
const CACHEABLE = /^\/(auth\/me|subjects(\/\d+)?|topics\/\d+|notes\/(recent|mine|\d+)|quizzes(\/\d+|\/attempts\/mine)?|maps(\/\d+)?)(\?[\w=&%-]*)?$/;
const QUICK_MS = 350;
let mem = null;
let saveTimer;
let slowUntil = 0; // server lento: per qualche secondo si usa subito la copia salvata

function cacheStore() {
  if (!mem) {
    try { mem = JSON.parse(localStorage.getItem(CACHE_KEY)) || { entries: {} }; } catch { mem = { entries: {} }; }
  }
  return mem;
}

function persistCache() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      mem.entries = Object.fromEntries(Object.entries(mem.entries).sort((a, b) => b[1].t - a[1].t).slice(0, 80));
      localStorage.setItem(CACHE_KEY, JSON.stringify(mem));
    } catch { /* spazio pieno o modalità privata */ }
  }, 300);
}

export function clearApiCache() {
  mem = { entries: {} };
  clearTimeout(saveTimer);
  try { localStorage.removeItem(CACHE_KEY); } catch { /* modalità privata */ }
}

function remember(path, data) {
  const store = cacheStore();
  if (path === '/auth/me') {
    const uid = data?.user?.id ?? null;
    if (uid !== store.uid) { mem = { uid, entries: {} }; } // un altro account: niente dati del precedente
    if (!uid) return persistCache();
  }
  mem.entries[path] = { t: Date.now(), d: data };
  persistCache();
}

export async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  if (method !== 'GET' || !CACHEABLE.test(path)) {
    const data = await request(path, opts);
    if (method !== 'GET' && !/^\/(presence|ai\/|notifications)/.test(path)) clearApiCache();
    return data;
  }
  const hit = cacheStore().entries[path];
  const net = request(path, opts).then((data) => { remember(path, data); return data; });
  if (!hit) return net;
  if (Date.now() < slowUntil) {
    net.catch(() => {});
    return hit.d;
  }
  const SAVED = Symbol('copia salvata');
  const first = await Promise.race([
    // rete assente o server in avvio: va bene la copia salvata; "non autorizzato" invece no
    net.catch((err) => (err.status && err.status < 500 ? Promise.reject(err) : SAVED)),
    new Promise((r) => { setTimeout(() => r(SAVED), QUICK_MS); }),
  ]);
  if (first === SAVED) {
    slowUntil = Date.now() + 8000;
    net.then(() => { slowUntil = 0; }, () => {});
    return hit.d;
  }
  return first;
}

export function toast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 3800);
}

export const toastError = (err) => toast(err?.message || String(err), 'error');

export function parseDate(s) {
  if (!s) return null;
  return new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
}

export function timeAgo(input) {
  const d = input instanceof Date ? input : (typeof input === 'number' ? new Date(input) : parseDate(input));
  if (!d) return '—';
  const sec = Math.round((Date.now() - d.getTime()) / 1000);
  if (sec < 45) return 'adesso';
  if (sec < 3600) return `${Math.round(sec / 60)} min fa`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h fa`;
  if (sec < 86400 * 7) return `${Math.round(sec / 86400)} g fa`;
  return d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const formatDate = (s) => parseDate(s)?.toLocaleString('it-IT', { dateStyle: 'medium', timeStyle: 'short' }) ?? '—';

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function formatBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

const TYPES = [
  [['pdf'], '📕', 'PDF'],
  [['doc', 'docx', 'odt', 'rtf', 'pages'], '📘', 'Documento'],
  [['xls', 'xlsx', 'ods', 'csv', 'tsv', 'numbers'], '📗', 'Foglio'],
  [['ppt', 'pptx', 'odp', 'key'], '📙', 'Presentazione'],
  [['html', 'htm', 'xhtml'], '🌐', 'Pagina web'],
  [['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'heic', 'ico'], '🖼️', 'Immagine'],
  [['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus'], '🎧', 'Audio'],
  [['mp4', 'webm', 'mov', 'mkv', 'ogv'], '🎬', 'Video'],
  [['md', 'markdown', 'txt', 'tex', 'log'], '📝', 'Testo'],
  [['zip', 'rar', '7z', 'tar', 'gz'], '🗜️', 'Archivio'],
  [['epub'], '📖', 'E-book'],
  [['js', 'ts', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'css', 'sql', 'sh', 'json', 'xml', 'yaml', 'yml'], '💻', 'Codice'],
];

export function fileType(ext) {
  const e = String(ext || '').toLowerCase();
  for (const [exts, icon, label] of TYPES) if (exts.includes(e)) return { icon, label };
  return { icon: '📄', label: 'File' };
}

export const isImageExt = (ext) => ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'].includes(String(ext).toLowerCase());

// Formule LaTeX: $$…$$, \[…\], \(…\) e $…$ (quest'ultimo solo se non sembra un prezzo).
const MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g;
export const hasMath = (text) => MATH_RE.test(text || '') && !(MATH_RE.lastIndex = 0);

let katexLoading = null;
/** Carica KaTeX solo quando serve; onReady viene chiamato a caricamento finito. */
export function ensureKatex(onReady) {
  if (window.katex) return true;
  if (!katexLoading) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/katex/katex.min.css';
    document.head.append(css);
    katexLoading = loadScript('/vendor/katex/katex.min.js').catch(() => { katexLoading = null; });
  }
  katexLoading.then(() => window.katex && onReady?.());
  return false;
}

export function renderMarkdown(md) {
  let text = md || '';
  const formulas = [];
  if (window.katex) {
    // le formule vengono messe da parte prima del Markdown, che altrimenti ne rovinerebbe i simboli
    text = text.replace(MATH_RE, (m, block, block2, inline2, inline) => {
      const tex = block ?? block2 ?? inline2 ?? inline;
      const display = block !== undefined || block2 !== undefined;
      try {
        formulas.push(window.katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' }));
        return `@@MATH${formulas.length - 1}@@`;
      } catch {
        return m;
      }
    });
  }
  const html = window.marked ? window.marked.parse(text, { breaks: true }) : esc(text).replace(/\n/g, '<br>');
  const clean = window.DOMPurify ? window.DOMPurify.sanitize(html) : esc(text);
  return formulas.length ? clean.replace(/@@MATH(\d+)@@/g, (m, i) => formulas[Number(i)] ?? m) : clean;
}

export const sanitize = (html) => (window.DOMPurify ? window.DOMPurify.sanitize(html) : esc(html));

const loadedScripts = new Map();
export function loadScript(src) {
  if (!loadedScripts.has(src)) {
    loadedScripts.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => {
        loadedScripts.delete(src);
        reject(new Error('Impossibile caricare il visualizzatore.'));
      };
      document.head.append(s);
    }));
  }
  return loadedScripts.get(src);
}

let pdfjsPromise;
export function loadPdfJs() {
  pdfjsPromise ??= import('/vendor/pdf.mjs').then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';
    return lib;
  });
  return pdfjsPromise;
}

// ---------- Salvataggio dei file ----------

export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Il file è pronto ma il tocco è "scaduto" mentre lo si preparava: serve un secondo tocco per salvarlo. */
function offerSave(file, title) {
  openModal('File pronto', `<p><strong>${esc(file.name)}</strong> è pronto.</p>
    <p class="muted small">Tocca il pulsante e scegli <strong>Salva su File</strong> (o <strong>Salva immagine</strong>).</p>
    <div class="modal-actions"><button class="btn btn-primary" type="button" id="save-file">💾 Salva il file</button></div>`);
  document.getElementById('save-file').addEventListener('click', async () => {
    try {
      await navigator.share({ files: [file], title });
      closeModal();
    } catch (err) {
      if (err.name !== 'AbortError') toastError(err);
    }
  });
}

/**
 * Salva un file sul dispositivo. Su iPhone/iPad (soprattutto nell'app installata) i download classici non
 * funzionano: si apre il foglio di condivisione con "Salva su File". Altrove parte un normale download.
 */
export async function saveBlob(blob, filename, title = filename, mime = '') {
  const file = new File([blob], filename, { type: blob.type || mime || 'application/octet-stream' });
  if (isIOS && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
    } catch (err) {
      if (err.name === 'NotAllowedError') offerSave(file, title);
      else if (err.name !== 'AbortError') throw err;
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  toast('Download avviato');
}

// ---------- Modale ----------

export function closeModal() {
  $('#modal').hidden = true;
  $('#modal-body').innerHTML = '';
}

/**
 * Apre una finestra modale con un form. onSubmit(formData, form) può restituire una Promise;
 * se lancia un errore il messaggio viene mostrato e la modale resta aperta.
 */
export function openModal(title, html, onSubmit) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#modal').hidden = false;
  const form = $('#modal-body form');
  if (form && onSubmit) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await onSubmit(new FormData(form), form);
        closeModal();
      } catch (err) {
        toastError(err);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    form.querySelector('input, textarea, select')?.focus();
  }
  return $('#modal-body');
}

export function confirmDialog(message, { confirmLabel = 'Conferma', danger = true } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    const body = openModal('Conferma', `
      <p>${esc(message)}</p>
      <div class="modal-actions">
        <button class="btn" data-a="no">Annulla</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-a="yes">${esc(confirmLabel)}</button>
      </div>`);
    body.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (!a) return;
      answered = true;
      closeModal();
      resolve(a === 'yes');
    });
    const observer = new MutationObserver(() => {
      if ($('#modal').hidden) {
        observer.disconnect();
        if (!answered) resolve(false);
      }
    });
    observer.observe($('#modal'), { attributes: true, attributeFilter: ['hidden'] });
  });
}

export function setAiContext(ctx) {
  state.aiContext = ctx;
  window.dispatchEvent(new Event('ai-context'));
}

export const spinner = () => '<div class="spinner" role="status" aria-label="Caricamento"></div>';

export function emptyState(icon, text, extra = '') {
  return `<div class="empty"><div class="big">${icon}</div><p>${text}</p>${extra}</div>`;
}

export const roleBadge = (role) => role === 'owner'
  ? '<span class="badge badge-role-owner">👑 VIP</span>'
  : role === 'moderator' ? '<span class="badge badge-role-moderator">Moderatore</span>' : '';

export const isOwner = () => state.user?.role === 'owner';
export const isModerator = () => ['owner', 'moderator'].includes(state.user?.role);
