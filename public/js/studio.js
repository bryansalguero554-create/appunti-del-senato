// Scheda "Studio" di un appunto: strumenti AI e contenuti già preparati.
import { state, api, esc, openModal, closeModal, toast, toastError, timeAgo, confirmDialog } from './util.js';
import { enablePush, pushStatus } from './notifications.js';

const svg = (paths) => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** Strumenti nell'ordine della griglia. "hint" compare nella finestra prima di iniziare. */
export const TOOLS = [
  { kind: 'audio', label: 'Audio', hue: 'var(--t-audio)', hint: 'Un podcast di ripasso a due voci, da ascoltare anche a schermo spento.',
    icon: svg('<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/>') },
  { kind: 'summary', label: 'Riassunto', hue: 'var(--t-summary)', hint: 'Introduzione, paragrafi ordinati e i punti da ricordare.',
    icon: svg('<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 12h7M9 16h5"/>') },
  { kind: 'map', label: 'Mappa mentale', hue: 'var(--t-map)', hint: 'Una mappa concettuale da ripassare, modificabile e scaricabile.',
    icon: svg('<circle cx="5" cy="12" r="2.4"/><circle cx="18" cy="5.5" r="2.4"/><circle cx="18" cy="18.5" r="2.4"/><path d="M7.3 11 15.7 6.6M7.3 13l8.4 4.4"/>') },
  { kind: 'slides', label: 'Presentazione', hue: 'var(--t-slides)', hint: 'Diapositive pronte per esporre, con cosa dire a voce.',
    icon: svg('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v3M8 20h8M7 9h6M7 12h10"/>') },
  { kind: 'flashcards', label: 'Flashcard', hue: 'var(--t-cards)', hint: 'Carte da girare per memorizzare definizioni, date e nomi.',
    icon: svg('<rect x="3" y="7" width="14" height="13" rx="2"/><path d="M7 4h12a2 2 0 0 1 2 2v11"/><path d="M7 12h6M7 15.5h4"/>') },
  { kind: 'quiz', label: 'Quiz', hue: 'var(--t-quiz)', hint: '10 domande a scelta multipla con correzione e spiegazioni.',
    icon: svg('<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M9.5 9.2a2.5 2.5 0 1 1 3.4 2.3c-.6.3-.9.8-.9 1.4v.6M12 16.8v.2"/>') },
  { kind: 'infographic', label: 'Infografica', hue: 'var(--t-info)', hint: 'Numeri chiave, linea del tempo e concetti in un colpo d\'occhio.',
    icon: svg('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>') },
  { kind: 'oral', label: 'Interrogazione', hue: 'var(--t-oral)', hint: 'Le domande che potrebbe farti il prof, con le risposte modello.',
    icon: svg('<path d="M4 5h16v10H9l-5 4z"/><path d="M9 9h6M9 12h3"/>') },
];
export const toolOf = (kind) => TOOLS.find((t) => t.kind === kind) || TOOLS[1];

function startTool(tool, note, onStarted) {
  if (!state.site.aiEnabled) return toast('L\'assistente AI non è ancora attivo su questo sito.', 'error');
  const body = openModal(`${tool.label}`, `
    <form class="studio-start" style="--hue:${tool.hue}">
      <div class="studio-start-icon">${tool.icon}</div>
      <p>${esc(tool.hint)}<br><span class="muted">Fonte: ${esc(note.title)}</span></p>
      <div class="field"><label for="st-focus">Su cosa concentrarsi? <span class="muted">(facoltativo)</span></label>
        <input id="st-focus" name="instructions" maxlength="1000" placeholder="Es. solo il capitolo 2, oppure date e personaggi"></div>
      <div class="modal-actions"><button class="btn btn-primary btn-lg" type="submit" style="width:100%">Crea ${esc(tool.label.toLowerCase())}</button></div>
      <p class="muted small" style="text-align:center;margin:0">Viene preparato in sottofondo: puoi chiudere la pagina, ti avvisiamo quando è pronto.</p>
    </form>`);
  body.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const { item } = await api('/studio', { method: 'POST', body: { noteId: note.id, kind: tool.kind, instructions: new FormData(e.target).get('instructions') } });
      closeModal();
      onStarted(item);
    } catch (err) {
      btn.disabled = false;
      toastError(err);
    }
  });
  return undefined;
}

function itemRow(item) {
  const tool = toolOf(item.kind);
  if (item.status === 'pending') {
    return `<div class="studio-item pending" style="--hue:${tool.hue}">
      <span class="studio-spin" aria-hidden="true"></span>
      <div class="studio-item-text"><strong>Sto preparando: ${esc(tool.label.toLowerCase())}…</strong><span>Torna tra qualche minuto</span></div>
      <button type="button" class="studio-del" data-del="${item.id}" aria-label="Annulla">✕</button>
    </div>`;
  }
  if (item.status === 'error') {
    return `<div class="studio-item failed" style="--hue:${tool.hue}">
      <span class="studio-item-icon">${tool.icon}</span>
      <div class="studio-item-text"><strong>${esc(tool.label)} non riuscito</strong><span>${esc(item.error || 'Errore sconosciuto')}</span></div>
      <button type="button" class="btn btn-sm" data-retry="${item.kind}">Riprova</button>
      <button type="button" class="studio-del" data-del="${item.id}" aria-label="Elimina">✕</button>
    </div>`;
  }
  return `<div class="studio-item" style="--hue:${tool.hue}">
    <a class="studio-item-link" href="${esc(item.link)}">
      <span class="studio-item-icon">${tool.icon}</span>
      <div class="studio-item-text"><strong>${esc(item.title)}</strong><span>${esc(tool.label)}, ${esc(timeAgo(item.updated_at))}</span></div>
    </a>
    ${item.legacy ? '' : `<button type="button" class="studio-del" data-del="${item.id}" aria-label="Elimina ${esc(item.title)}">✕</button>`}
  </div>`;
}

/** Disegna la scheda Studio dentro "el". Restituisce una funzione che la ferma (polling). */
export function renderStudio(el, note) {
  let items = [];
  let timer = null;
  let stopped = false;

  el.innerHTML = `
    <div class="studio-grid">${TOOLS.map((t) => `<button type="button" class="studio-tool" data-kind="${t.kind}" style="--hue:${t.hue}">
      <span class="studio-tool-icon">${t.icon}</span><span class="studio-tool-label">${esc(t.label)}</span></button>`).join('')}</div>
    <div class="studio-items" id="studio-items" aria-live="polite"></div>`;
  const box = el.querySelector('#studio-items');

  const paint = async () => {
    const pending = items.some((i) => i.status === 'pending');
    let notifyRow = '';
    if (pending) {
      const push = await pushStatus();
      if (push === 'off') notifyRow = '<button type="button" class="studio-notify" data-notify>Avvisami quando è pronto</button>';
      else if (push === 'on') notifyRow = '<p class="studio-note">Riceverai una notifica appena è pronto.</p>';
    }
    box.innerHTML = items.length
      ? `<h2 class="studio-items-title">I tuoi contenuti</h2>${items.map(itemRow).join('')}${notifyRow}`
      : '<p class="studio-empty">Scegli uno strumento: l\'AI lo prepara a partire da questo appunto e lo trovi qui.</p>';
  };

  const load = async () => {
    try {
      ({ items } = await api(`/studio?noteId=${note.id}`));
    } catch (err) {
      if (!items.length) box.innerHTML = `<p class="studio-empty">${esc(err.message)}</p>`;
      return;
    }
    if (stopped) return;
    await paint();
    clearTimeout(timer);
    if (items.some((i) => i.status === 'pending')) timer = setTimeout(load, 4000);
  };

  const onStarted = (item) => {
    items = [item, ...items];
    paint();
    clearTimeout(timer);
    timer = setTimeout(load, 4000);
  };

  el.addEventListener('click', async (e) => {
    const toolBtn = e.target.closest('[data-kind]');
    if (toolBtn) return startTool(toolOf(toolBtn.dataset.kind), note, onStarted);
    const retry = e.target.closest('[data-retry]');
    if (retry) return startTool(toolOf(retry.dataset.retry), note, onStarted);
    const del = e.target.closest('[data-del]');
    if (del) {
      const item = items.find((i) => i.id === Number(del.dataset.del));
      if (item?.status === 'ready' && !(await confirmDialog(`Eliminare "${item.title}"?`, { confirmLabel: 'Elimina' }))) return undefined;
      try {
        await api(`/studio/${del.dataset.del}`, { method: 'DELETE' });
        items = items.filter((i) => i.id !== Number(del.dataset.del));
        paint();
      } catch (err) {
        toastError(err);
      }
      return undefined;
    }
    if (e.target.closest('[data-notify]')) {
      try {
        await enablePush();
      } catch (err) {
        toastError(err);
      }
      paint();
    }
    return undefined;
  });

  load();
  const onVisible = () => { if (document.visibilityState === 'visible' && !stopped) load(); };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
