// Pagina di un contenuto dello Studio (riassunto, flashcard, audio, presentazione, infografica, interrogazione).
import { api, esc, renderMarkdown, toast, toastError, confirmDialog, saveBlob, hasMath, ensureKatex } from '../util.js';
import { toolOf } from '../studio.js';

const md = (text) => renderMarkdown(text || '');
const inline = (text) => md(text).replace(/^<p>([\s\S]*)<\/p>\s*$/, '$1');

// ---------- Testo scaricabile ----------
function asMarkdown(item) {
  const d = item.data;
  const out = [`# ${item.title}`, ''];
  if (item.kind === 'summary') {
    if (d.intro) out.push(d.intro, '');
    d.sections.forEach((s) => out.push(`## ${s.heading}`, '', s.text, ''));
    if (d.key_points.length) out.push('## Da ricordare', '', ...d.key_points.map((p) => `- ${p}`));
  } else if (item.kind === 'flashcards') {
    d.cards.forEach((c, i) => out.push(`${i + 1}. **${c.front}**`, `   ${c.back}`, ''));
  } else if (item.kind === 'audio') {
    d.lines.forEach((l) => out.push(`**${l.speaker === 'B' ? 'Luca' : 'Sara'}:** ${l.text}`, ''));
  } else if (item.kind === 'slides') {
    if (d.subtitle) out.push(d.subtitle, '');
    d.slides.forEach((s, i) => out.push(`## ${i + 1}. ${s.title}`, '', ...s.bullets.map((b) => `- ${b}`), '', s.note ? `> ${s.note}` : '', ''));
  } else if (item.kind === 'infographic') {
    if (d.subtitle) out.push(d.subtitle, '');
    d.stats.forEach((s) => out.push(`- **${s.value}** ${s.label}`));
    if (d.timeline.length) out.push('', '## Linea del tempo', '', ...d.timeline.map((t) => `- **${t.when}** ${t.what}`));
    d.blocks.forEach((b) => out.push('', `## ${b.emoji} ${b.heading}`, '', ...b.points.map((p) => `- ${p}`)));
    if (d.takeaway) out.push('', `> ${d.takeaway}`);
  } else if (item.kind === 'oral') {
    d.questions.forEach((q, i) => out.push(`## ${i + 1}. ${q.question}`, '', q.answer, '', q.tip ? `*Consiglio: ${q.tip}*` : '', ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

// ---------- Riassunto ----------
function renderSummary(el, d) {
  el.innerHTML = `<article class="sv-article prose">
    ${d.intro ? `<p class="sv-lead">${esc(d.intro)}</p>` : ''}
    ${d.sections.map((s) => `${s.heading ? `<h2>${esc(s.heading)}</h2>` : ''}${md(s.text)}`).join('')}
    ${d.key_points.length ? `<aside class="sv-keypoints"><h2>Da ricordare</h2><ul>${d.key_points.map((p) => `<li>${inline(p)}</li>`).join('')}</ul></aside>` : ''}
  </article>`;
}

// ---------- Interrogazione ----------
function renderOral(el, d) {
  el.innerHTML = `<div class="sv-oral">
    <p class="muted">Prova a rispondere a voce, poi apri la risposta modello.</p>
    ${d.questions.map((q, i) => `<details class="sv-q">
      <summary><span class="sv-q-n">${i + 1}</span><span class="sv-q-text">${esc(q.question)}</span><span class="sv-q-open">Mostra risposta</span></summary>
      <div class="sv-q-body prose">${md(q.answer)}${q.tip ? `<p class="sv-tip">${inline(q.tip)}</p>` : ''}</div>
    </details>`).join('')}
  </div>`;
}

// ---------- Flashcard ----------
function renderCards(el, d) {
  let order = d.cards.map((_, i) => i);
  let pos = 0;
  let flipped = false;
  const toReview = new Set();
  const known = new Set();
  el.innerHTML = `<div class="sv-cards">
    <div class="sv-progress"><span id="fc-count"></span><div class="sv-bar"><span id="fc-bar"></span></div></div>
    <button type="button" class="fc" id="fc" aria-live="polite">
      <span class="fc-inner"><span class="fc-face fc-front" id="fc-front"></span><span class="fc-face fc-back" id="fc-back"></span></span>
    </button>
    <p class="muted small sv-center" id="fc-hint">Tocca la carta per girarla</p>
    <div class="fc-actions">
      <button type="button" class="btn" id="fc-prev" aria-label="Carta precedente">‹</button>
      <button type="button" class="btn fc-again" id="fc-again">Da ripassare</button>
      <button type="button" class="btn fc-know" id="fc-know">La so</button>
      <button type="button" class="btn" id="fc-next" aria-label="Carta successiva">›</button>
    </div>
    <div class="fc-end" id="fc-end" hidden></div>
    <div class="sv-center"><button type="button" class="link-btn" id="fc-shuffle">Mescola le carte</button></div>
  </div>`;
  const $ = (s) => el.querySelector(s);
  const show = () => {
    const done = pos >= order.length;
    $('#fc').hidden = done;
    el.querySelector('.fc-actions').hidden = done;
    $('#fc-hint').hidden = done;
    $('#fc-end').hidden = !done;
    $('#fc-count').textContent = `${Math.min(pos + 1, order.length)} di ${order.length}`;
    $('#fc-bar').style.width = `${(Math.min(pos, order.length) / order.length) * 100}%`;
    if (done) {
      const again = [...toReview];
      $('#fc-end').innerHTML = `<h2>Mazzo finito</h2><p>${known.size} carte sapute, ${again.length} da ripassare.</p>
        ${again.length ? '<button type="button" class="btn btn-primary" data-review>Ripassa quelle da rivedere</button>' : ''}
        <button type="button" class="btn" data-restart>Ricomincia da capo</button>`;
      return;
    }
    const c = d.cards[order[pos]];
    flipped = false;
    $('#fc').classList.remove('flipped');
    $('#fc-front').innerHTML = inline(c.front);
    $('#fc-back').innerHTML = inline(c.back);
  };
  const next = () => { pos += 1; show(); };
  $('#fc').addEventListener('click', () => { flipped = !flipped; $('#fc').classList.toggle('flipped', flipped); });
  $('#fc-prev').addEventListener('click', () => { pos = Math.max(0, pos - 1); show(); });
  $('#fc-next').addEventListener('click', next);
  $('#fc-know').addEventListener('click', () => { known.add(order[pos]); toReview.delete(order[pos]); next(); });
  $('#fc-again').addEventListener('click', () => { toReview.add(order[pos]); known.delete(order[pos]); next(); });
  $('#fc-shuffle').addEventListener('click', () => {
    order = order.map((v) => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    pos = 0;
    show();
  });
  $('#fc-end').addEventListener('click', (e) => {
    if (e.target.closest('[data-review]')) { order = [...toReview]; toReview.clear(); }
    else if (e.target.closest('[data-restart]')) order = d.cards.map((_, i) => i);
    else return;
    known.clear();
    pos = 0;
    show();
  });
  const onKey = (e) => {
    if (e.target.closest('input, textarea')) return;
    if (e.key === 'ArrowRight') next();
    else if (e.key === 'ArrowLeft') { pos = Math.max(0, pos - 1); show(); }
    else if (e.key === ' ' && pos < order.length) { e.preventDefault(); $('#fc').click(); }
  };
  document.addEventListener('keydown', onKey);
  window.addEventListener('route-change', () => document.removeEventListener('keydown', onKey), { once: true });
  show();
}

// ---------- Presentazione ----------
function renderSlides(el, d, title) {
  const slides = [{ cover: true, title, subtitle: d.subtitle }, ...d.slides];
  let i = 0;
  el.innerHTML = `<div class="sv-slides">
    <div class="slide-stage" id="stage" tabindex="0" aria-roledescription="presentazione"></div>
    <div class="slide-bar">
      <button type="button" class="btn" id="sl-prev" aria-label="Diapositiva precedente">‹</button>
      <span id="sl-count"></span>
      <button type="button" class="btn" id="sl-next" aria-label="Diapositiva successiva">›</button>
      <button type="button" class="btn" id="sl-full">Schermo intero</button>
      <button type="button" class="btn" id="sl-close" aria-label="Esci dallo schermo intero">Chiudi</button>
    </div>
    <div class="slide-note" id="sl-note"></div>
  </div>`;
  const stage = el.querySelector('#stage');
  const show = () => {
    const s = slides[i];
    stage.innerHTML = s.cover
      ? `<div class="slide slide-cover"><h2>${esc(s.title)}</h2>${s.subtitle ? `<p>${esc(s.subtitle)}</p>` : ''}</div>`
      : `<div class="slide"><h2>${esc(s.title)}</h2><ul>${s.bullets.map((b) => `<li>${inline(b)}</li>`).join('')}</ul><span class="slide-n">${i}</span></div>`;
    el.querySelector('#sl-count').textContent = `${i + 1} / ${slides.length}`;
    el.querySelector('#sl-note').innerHTML = s.note ? `<strong>Cosa dire</strong><p>${esc(s.note)}</p>` : '';
    el.querySelector('#sl-prev').disabled = i === 0;
    el.querySelector('#sl-next').disabled = i === slides.length - 1;
  };
  const go = (n) => { i = Math.min(slides.length - 1, Math.max(0, n)); show(); };
  el.querySelector('#sl-prev').addEventListener('click', () => go(i - 1));
  el.querySelector('#sl-next').addEventListener('click', () => go(i + 1));
  stage.addEventListener('click', (e) => go(e.offsetX < stage.clientWidth / 3 ? i - 1 : i + 1));
  // Su iPhone il browser non permette lo schermo intero vero: le diapositive coprono tutta la pagina
  const box = el.querySelector('.sv-slides');
  const setFull = (on) => {
    box.classList.toggle('is-full', on);
    document.documentElement.classList.toggle('slides-full', on);
  };
  el.querySelector('#sl-full').addEventListener('click', () => {
    const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (req) Promise.resolve(req.call(stage)).catch(() => setFull(true));
    else setFull(true);
  });
  el.querySelector('#sl-close').addEventListener('click', () => setFull(false));
  window.addEventListener('route-change', () => setFull(false), { once: true });
  const onKey = (e) => {
    if (e.target.closest('input, textarea')) return;
    if (e.key === 'Escape' && box.classList.contains('is-full')) { setFull(false); return; }
    if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); go(i + 1); }
    if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); go(i - 1); }
  };
  document.addEventListener('keydown', onKey);
  window.addEventListener('route-change', () => document.removeEventListener('keydown', onKey), { once: true });
  show();
}

// ---------- Infografica ----------
function renderInfographic(el, d, title) {
  el.innerHTML = `<div class="ig">
    <header class="ig-head"><h2>${esc(title)}</h2>${d.subtitle ? `<p>${esc(d.subtitle)}</p>` : ''}</header>
    ${d.stats.length ? `<div class="ig-stats">${d.stats.map((s) => `<div class="ig-stat"><strong>${esc(s.value)}</strong><span>${esc(s.label)}</span></div>`).join('')}</div>` : ''}
    <div class="ig-blocks">${d.blocks.map((b) => `<section class="ig-block"><h3><span aria-hidden="true">${esc(b.emoji)}</span>${esc(b.heading)}</h3>
      <ul>${b.points.map((p) => `<li>${inline(p)}</li>`).join('')}</ul></section>`).join('')}</div>
    ${d.timeline.length ? `<section class="ig-timeline"><h3>Linea del tempo</h3><ol>${d.timeline.map((t) => `<li><strong>${esc(t.when)}</strong><span>${esc(t.what)}</span></li>`).join('')}</ol></section>` : ''}
    ${d.takeaway ? `<p class="ig-takeaway">${esc(d.takeaway)}</p>` : ''}
  </div>`;
}

// ---------- Audio (voce del dispositivo) ----------
const FEMALE = /alice|federica|elsa|paola|emma|isabella|giulia|sara|chiara|francesca|female|donna|elisabetta|bianca|carla|silvia/i;
const MALE = /luca|diego|cosimo|giorgio|giuseppe|marco|male|uomo|roberto|calogero|benigno|rocko|eddy|reed|grandpa/i;

function italianVoices() {
  const all = window.speechSynthesis?.getVoices() || [];
  const it = all.filter((v) => /^it([-_]|$)/i.test(v.lang));
  const pick = (re) => it.find((v) => re.test(v.name));
  const a = pick(FEMALE) || it[0] || null;
  const b = pick(MALE) || it.find((v) => v !== a) || a;
  return { a, b, same: a === b, found: it.length > 0 };
}

const minutes = (d) => ((m) => (m === 1 ? 'circa 1 minuto' : `circa ${m} minuti`))(Math.max(1, Math.round(d.lines.reduce((n, l) => n + l.text.length, 0) / 900)));

function renderAudio(el, d, _title, item) {
  const synth = window.speechSynthesis || null;
  let i = 0;
  let playing = false;
  let rate = 1;
  let voices = italianVoices();
  // "ai": voce naturale generata da Gemini (file audio); "device": sintesi vocale del dispositivo
  let mode = 'ai';
  let audio = null;
  let loading = false;
  // posizione di inizio di ogni battuta nel file, stimata dalla lunghezza del testo
  const lens = d.lines.map((l) => l.text.length + 12);
  const total = lens.reduce((a, b) => a + b, 0);
  const starts = lens.map((_, n) => lens.slice(0, n).reduce((a, b) => a + b, 0) / total);

  el.innerHTML = `<div class="sv-audio">
    <div class="audio-player">
      <button type="button" class="audio-play" id="au-play" aria-label="Ascolta"><span class="au-icon"></span></button>
      <div class="audio-info">
        <strong>Ripasso a due voci</strong>
        <span id="au-status">${d.lines.length} battute, ${minutes(d)}</span>
        <div class="sv-bar" id="au-track"><span id="au-bar"></span></div>
      </div>
      <button type="button" class="btn btn-sm" id="au-rate" aria-label="Velocità">1×</button>
    </div>
    <div class="audio-voice" role="radiogroup" aria-label="Voce">
      <button type="button" role="radio" data-mode="ai" aria-checked="true">Voce AI naturale</button>
      ${synth ? '<button type="button" role="radio" data-mode="device" aria-checked="false">Voce del dispositivo</button>' : ''}
    </div>
    <ol class="transcript" id="au-lines">${d.lines.map((l, n) => `<li data-i="${n}" class="${l.speaker === 'B' ? 'luca' : 'sara'}">
      <span class="who">${l.speaker === 'B' ? 'Luca' : 'Sara'}</span><span class="what">${esc(l.text)}</span></li>`).join('')}</ol>
    <p class="muted small" id="au-hint"></p>
  </div>`;
  const $ = (s) => el.querySelector(s);
  const status = (t) => { $('#au-status').textContent = t || `${d.lines.length} battute, ${minutes(d)}`; };
  const hint = () => {
    $('#au-hint').textContent = mode === 'ai'
      ? 'La voce AI viene preparata la prima volta che premi play (uno o due minuti), poi parte subito.'
      : 'Voce del tuo dispositivo: su iPhone, iPad e Mac le voci italiane migliori si scaricano da Impostazioni › Accessibilità › Contenuto letto ad alta voce.';
  };
  const mark = (progress) => {
    el.querySelectorAll('#au-lines li').forEach((li, n) => li.classList.toggle('now', playing && n === i));
    $('#au-bar').style.width = `${(progress ?? i / d.lines.length) * 100}%`;
    $('#au-play').classList.toggle('on', playing);
    $('#au-play').classList.toggle('loading', loading);
    $('#au-play').setAttribute('aria-label', loading ? 'Preparazione' : playing ? 'Pausa' : 'Ascolta');
    const now = el.querySelector('#au-lines li.now');
    if (now) now.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  // ---- voce AI ----
  const lineAt = (p) => { let n = 0; while (n + 1 < starts.length && starts[n + 1] <= p) n += 1; return n; };
  const attach = () => {
    audio = new Audio(`/api/studio/${item.id}/voice.wav`);
    audio.preload = 'auto';
    audio.playbackRate = rate;
    audio.addEventListener('timeupdate', () => {
      if (!audio.duration) return;
      const p = audio.currentTime / audio.duration;
      const n = lineAt(p);
      if (n !== i) { i = n; }
      mark(p);
    });
    audio.addEventListener('ended', () => { playing = false; i = 0; mark(0); });
    audio.addEventListener('pause', () => { if (playing && !audio.ended) { playing = false; mark(audio.currentTime / (audio.duration || 1)); } });
    audio.addEventListener('play', () => { playing = true; mark(); });
  };
  const playAi = async (from) => {
    if (!audio && !item.voice) {
      loading = true; mark(); status('Preparo la voce AI… (uno o due minuti)');
      try {
        await api(`/studio/${item.id}/voice`, { method: 'POST' });
        item.voice = true;
      } catch (err) {
        loading = false; status();
        if (synth) { toast(`${err.message} Uso la voce del dispositivo.`, 'error'); setMode('device'); playDevice(from ?? 0); }
        else toastError(err);
        return;
      }
      loading = false; status();
    }
    if (!audio) attach();
    const seek = () => { if (from != null && audio.duration) audio.currentTime = starts[from] * audio.duration; };
    if (from != null) { if (audio.readyState >= 1) seek(); else audio.addEventListener('loadedmetadata', seek, { once: true }); }
    try {
      await audio.play();
    } catch {
      playing = false; mark();
      status('Voce pronta: premi play per ascoltare');
    }
  };

  // ---- voce del dispositivo ----
  const speak = () => {
    if (!playing) return;
    if (i >= d.lines.length) { playing = false; i = 0; mark(); return; }
    const line = d.lines[i];
    const u = new SpeechSynthesisUtterance(line.text);
    const v = line.speaker === 'B' ? voices.b : voices.a;
    if (v) u.voice = v;
    u.lang = v?.lang || 'it-IT';
    u.rate = rate;
    if (voices.same || !v) u.pitch = line.speaker === 'B' ? 0.85 : 1.15; // una sola voce: si cambia il tono
    u.onend = () => { if (playing) { i += 1; speak(); } };
    u.onerror = (e) => { if (e.error !== 'interrupted' && e.error !== 'canceled') { playing = false; mark(); toast('Lettura interrotta dal dispositivo.', 'error'); } };
    mark();
    synth.speak(u);
  };
  const playDevice = (from) => {
    voices = italianVoices();
    if (!voices.found) toast('Nessuna voce italiana sul dispositivo: uso quella predefinita.');
    if (from != null) i = from;
    playing = true;
    synth.cancel();
    speak();
  };

  const stop = () => {
    playing = false;
    if (audio) audio.pause();
    synth?.cancel();
    mark();
  };
  const setMode = (m) => {
    if (m === mode) return;
    stop();
    mode = m;
    el.querySelectorAll('.audio-voice [data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === m)));
    hint();
  };
  const play = (from) => (mode === 'ai' ? playAi(from) : playDevice(from));

  $('#au-play').addEventListener('click', () => {
    if (loading) return;
    if (playing) { stop(); return; }
    play(mode === 'ai' ? null : i);
  });
  $('#au-rate').addEventListener('click', () => {
    rate = rate === 1 ? 1.25 : rate === 1.25 ? 1.5 : rate === 1.5 ? 0.85 : 1;
    $('#au-rate').textContent = `${rate}×`.replace('.', ',');
    if (audio) audio.playbackRate = rate;
    if (playing && mode === 'device') { synth.cancel(); speak(); }
  });
  $('#au-lines').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li || loading) return;
    synth?.cancel();
    play(Number(li.dataset.i));
  });
  el.querySelector('.audio-voice').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (b) setMode(b.dataset.mode);
  });
  if (synth) synth.onvoiceschanged = () => { voices = italianVoices(); };
  window.addEventListener('route-change', () => { playing = false; audio?.pause(); synth?.cancel(); }, { once: true });
  hint();
  mark();
}

const RENDER = { summary: renderSummary, oral: renderOral, flashcards: renderCards, slides: renderSlides, infographic: renderInfographic, audio: renderAudio };

export async function renderStudioItem(app, { params: [id] }) {
  const { item } = await api(`/studio/${id}`);
  if (item.status === 'ready' && item.link && !item.link.startsWith('#/studio/')) {
    location.replace(item.link);
    return;
  }
  const tool = toolOf(item.kind);
  const back = item.note_id ? `#/appunto/${item.note_id}?tab=studio` : '#/';
  app.className = 'container studio-page';
  app.innerHTML = `
    <a class="sv-back" href="${back}">‹ ${esc(item.note_title || 'Torna all\'appunto')}</a>
    <header class="sv-head" style="--hue:${tool.hue}">
      <span class="sv-kind">${tool.icon}${esc(tool.label)}</span>
      <h1>${esc(item.title)}</h1>
      ${item.status === 'ready' ? `<div class="sv-actions">
        <button type="button" class="btn btn-sm" id="sv-copy">Copia testo</button>
        <button type="button" class="btn btn-sm" id="sv-download">Scarica</button>
        ${item.kind === 'infographic' ? '<button type="button" class="btn btn-sm" id="sv-print">Stampa o salva PDF</button>' : ''}
        <button type="button" class="btn btn-sm btn-ghost danger" id="sv-delete">Elimina</button>
      </div>` : ''}
    </header>
    <div class="sv-body" id="sv-body"></div>`;
  const body = app.querySelector('#sv-body');
  if (item.status === 'pending') {
    body.innerHTML = '<div class="studio-item pending"><span class="studio-spin"></span><div class="studio-item-text"><strong>Sto ancora preparando questo contenuto…</strong><span>Riceverai una notifica quando è pronto.</span></div></div>';
    return;
  }
  if (item.status === 'error') {
    body.innerHTML = `<div class="studio-item failed"><div class="studio-item-text"><strong>Non è stato possibile prepararlo</strong><span>${esc(item.error || '')}</span></div><a class="btn btn-sm" href="${back}">Riprova dallo Studio</a></div>`;
    return;
  }
  const draw = () => RENDER[item.kind]?.(body, item.data, item.title, item);
  draw();
  // le formule vengono disegnate appena KaTeX è pronto
  if (hasMath(JSON.stringify(item.data))) ensureKatex(draw);

  const text = () => asMarkdown(item);
  app.querySelector('#sv-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text());
      toast('Testo copiato');
    } catch {
      toast('Copia non riuscita', 'error');
    }
  });
  app.querySelector('#sv-download')?.addEventListener('click', () => {
    const name = `${item.title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'studio'}.md`;
    saveBlob(new Blob([text()], { type: 'text/markdown' }), name, item.title, 'text/markdown').catch(toastError);
  });
  app.querySelector('#sv-print')?.addEventListener('click', () => window.print());
  app.querySelector('#sv-delete')?.addEventListener('click', async () => {
    if (!(await confirmDialog(`Eliminare "${item.title}"?`, { confirmLabel: 'Elimina' }))) return;
    try {
      await api(`/studio/${item.id}`, { method: 'DELETE' });
      toast('Eliminato');
      location.hash = back;
    } catch (err) {
      toastError(err);
    }
  });
}
