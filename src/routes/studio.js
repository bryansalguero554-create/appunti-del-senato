// Studio: contenuti di studio preparati dall'AI a partire da un appunto (riassunto, flashcard, audio,
// presentazione, infografica, domande dell'interrogazione, quiz e mappa). Vengono creati in sottofondo:
// lo studente può chiudere la pagina e riceve una notifica quando sono pronti.
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { config } from '../config.js';
import { speakDialogue } from '../gemini.js';
import { db } from '../db.js';
import { requireAuth, hasRole } from '../auth.js';
import { getNote } from './content.js';
import { notify } from '../notify.js';
import { scheduleBackup } from '../backup.js';
import {
  aiUnavailableReason, friendlyAiError, askJson, noteMaterial, quizForNote, mapForNote,
} from './ai.js';

db.exec(`
CREATE TABLE IF NOT EXISTS studio_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'error')),
  error TEXT,
  data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_studio_user_note ON studio_items(user_id, note_id, id);
`);

// Un riavvio del server interrompe i lavori in corso: vengono segnati come non riusciti.
db.prepare(`UPDATE studio_items SET status = 'error', error = 'Interrotto da un riavvio del server: riprova.', updated_at = datetime('now')
            WHERE status = 'pending'`).run();

const MAX_PENDING_PER_USER = 3;

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

/** Converte uno schema JSON nel formato richiesto da Gemini (tipi in maiuscolo, ordine dei campi). */
function toGemini(schema) {
  const out = { type: schema.type.toUpperCase() };
  if (schema.items) out.items = toGemini(schema.items);
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, toGemini(v)]));
    out.required = schema.required;
    out.propertyOrdering = Object.keys(schema.properties);
  }
  return out;
}

const S = { type: 'string' };
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const arr = (items) => ({ type: 'array', items });

function need(items, min, what) {
  if (items.length < min) throw new Error(`Risultato vuoto: troppo pochi ${what}.`);
  return items;
}

const SOURCE_RULE = (material) => (material.length
  ? 'Basati sull\'appunto allegato e non inventare fatti che non ci sono; se aggiungi qualcosa di esterno, deve essere corretto e a livello di scuola superiore.'
  : 'L\'appunto non è leggibile: usa le tue conoscenze sull\'argomento, a livello di scuola superiore.');

/** Strumenti dello Studio. "build" prepara la richiesta, "normalize" controlla e ripulisce il risultato. */
const KINDS = {
  summary: {
    label: 'Riassunto',
    schema: obj({ title: S, intro: S, sections: arr(obj({ heading: S, text: S })), key_points: arr(S) }),
    build: (note) => `Scrivi un riassunto di studio dell'appunto "${note.title}" (materia "${note.subject_name}", argomento "${note.topic_name}").
- "intro": 2-3 frasi che dicono di cosa parla e perché è importante.
- "sections": 3-7 sezioni nell'ordine logico dell'argomento; "text" in Markdown (paragrafi brevi, **grassetto** per i termini chiave, elenchi se servono).
- "key_points": 5-8 punti da ricordare, una frase ciascuno.`,
    normalize: (d) => ({
      title: str(d.title, 150),
      intro: str(d.intro, 1500),
      sections: need(list(d.sections, 10).map((x) => ({ heading: str(x?.heading, 150), text: str(x?.text, 5000) })).filter((x) => x.text), 1, 'paragrafi'),
      key_points: list(d.key_points, 12).map((x) => str(x, 400)).filter(Boolean),
    }),
  },
  flashcards: {
    label: 'Flashcard',
    schema: obj({ title: S, cards: arr(obj({ front: S, back: S })) }),
    build: (note) => `Crea un mazzo di flashcard per memorizzare l'appunto "${note.title}" (materia "${note.subject_name}").
- 12-20 carte. "front": una domanda o un termine breve; "back": la risposta essenziale (massimo 2 frasi).
- Copri definizioni, date, persone, cause/conseguenze e formule importanti. Niente doppioni.`,
    normalize: (d) => ({
      title: str(d.title, 150),
      cards: need(list(d.cards, 40).map((c) => ({ front: str(c?.front, 300), back: str(c?.back, 800) })).filter((c) => c.front && c.back), 3, 'carte'),
    }),
  },
  audio: {
    label: 'Audio',
    schema: obj({ title: S, lines: arr(obj({ speaker: S, text: S })) }),
    build: (note) => `Scrivi il copione di un breve podcast di ripasso in italiano sull'appunto "${note.title}" (materia "${note.subject_name}").
Due conduttori: "A" (Sara, fa le domande e collega i concetti) e "B" (Luca, spiega). Tono vivace e naturale, come due compagni bravi che ripassano insieme.
- 18-30 battute ("speaker" è "A" o "B"), ognuna di 1-3 frasi parlate (niente elenchi, niente simboli, niente Markdown; numeri e date scritti come si leggono).
- Apri presentando l'argomento, spiega i concetti in ordine con esempi, chiudi con un riepilogo dei 3 punti più importanti.`,
    normalize: (d) => ({
      title: str(d.title, 150),
      lines: need(list(d.lines, 60).map((l) => ({ speaker: /^b|luca/i.test(String(l?.speaker || '')) ? 'B' : 'A', text: str(l?.text, 700) })).filter((l) => l.text), 4, 'battute'),
    }),
  },
  slides: {
    label: 'Presentazione',
    schema: obj({ title: S, subtitle: S, slides: arr(obj({ title: S, bullets: arr(S), note: S })) }),
    build: (note) => `Prepara una presentazione per esporre in classe l'appunto "${note.title}" (materia "${note.subject_name}").
- 6-10 diapositive in ordine logico; la prima introduce l'argomento, l'ultima riassume.
- "bullets": 2-5 punti brevi per diapositiva (massimo 12 parole ciascuno).
- "note": cosa dire a voce su quella diapositiva (2-3 frasi).`,
    normalize: (d) => ({
      title: str(d.title, 150),
      subtitle: str(d.subtitle, 200),
      slides: need(list(d.slides, 16).map((x) => ({
        title: str(x?.title, 150),
        bullets: list(x?.bullets, 7).map((b) => str(b, 250)).filter(Boolean),
        note: str(x?.note, 1000),
      })).filter((x) => x.title), 2, 'diapositive'),
    }),
  },
  infographic: {
    label: 'Infografica',
    schema: obj({
      title: S, subtitle: S,
      stats: arr(obj({ value: S, label: S })),
      timeline: arr(obj({ when: S, what: S })),
      blocks: arr(obj({ emoji: S, heading: S, points: arr(S) })),
      takeaway: S,
    }),
    build: (note) => `Prepara i contenuti di un'infografica di ripasso sull'appunto "${note.title}" (materia "${note.subject_name}").
- "stats": 0-4 numeri o date chiave davvero presenti nell'argomento ("value" brevissimo, es. "1789"; "label" di poche parole). Lascia vuoto se non ce ne sono.
- "timeline": 0-7 tappe in ordine cronologico, solo se l'argomento ha una sequenza nel tempo o in fasi.
- "blocks": 3-5 blocchi tematici con un'emoji, un titolo breve e 2-4 punti brevissimi.
- "takeaway": la frase da ricordare.`,
    normalize: (d) => ({
      title: str(d.title, 150),
      subtitle: str(d.subtitle, 250),
      stats: list(d.stats, 4).map((x) => ({ value: str(x?.value, 24), label: str(x?.label, 80) })).filter((x) => x.value && x.label),
      timeline: list(d.timeline, 10).map((x) => ({ when: str(x?.when, 40), what: str(x?.what, 200) })).filter((x) => x.what),
      blocks: need(list(d.blocks, 6).map((b) => ({
        emoji: [...str(b?.emoji, 16)].slice(0, 2).join(''),
        heading: str(b?.heading, 100),
        points: list(b?.points, 6).map((p) => str(p, 200)).filter(Boolean),
      })).filter((b) => b.heading), 1, 'blocchi'),
      takeaway: str(d.takeaway, 400),
    }),
  },
  oral: {
    label: 'Interrogazione',
    schema: obj({ title: S, questions: arr(obj({ question: S, answer: S, tip: S })) }),
    build: (note) => `Prepara lo studente a un'interrogazione orale sull'appunto "${note.title}" (materia "${note.subject_name}").
- 8-12 domande che un professore delle superiori farebbe davvero, dalle più generali alle più specifiche, inclusi collegamenti e "perché".
- "answer": una risposta modello da dire a voce, chiara e completa (4-8 frasi; puoi usare **grassetto** per le parole chiave).
- "tip": un consiglio breve su cosa non dimenticare o su un collegamento da proporre.`,
    normalize: (d) => ({
      title: str(d.title, 150),
      questions: need(list(d.questions, 16).map((q) => ({ question: str(q?.question, 400), answer: str(q?.answer, 3000), tip: str(q?.tip, 400) })).filter((q) => q.question && q.answer), 2, 'domande'),
    }),
  },
  quiz: { label: 'Quiz' },
  map: { label: 'Mappa mentale' },
};

const linkOf = (item, data) => {
  if (item.kind === 'quiz' && data?.ref) return `#/quiz/${data.ref}`;
  if (item.kind === 'map' && data?.ref) return `#/mappa/${data.ref}`;
  return `#/studio/${item.id}`;
};

function publicItem(row, withData = false) {
  const data = row.data ? JSON.parse(row.data) : null;
  return {
    id: row.id,
    note_id: row.note_id,
    kind: row.kind,
    label: KINDS[row.kind]?.label || row.kind,
    title: row.title,
    status: row.status,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
    link: row.status === 'ready' ? linkOf(row, data) : null,
    ...(row.kind === 'audio' && row.status === 'ready' ? { voice: fs.existsSync(voiceFile(row.id)) } : {}),
    ...(withData ? { data, note_title: row.note_title ?? null } : {}),
  };
}

async function runJob(itemId, user, note, kind, instructions) {
  const setDone = db.prepare("UPDATE studio_items SET status = 'ready', title = ?, data = ?, error = NULL, updated_at = datetime('now') WHERE id = ?");
  try {
    const { material } = await noteMaterial(note.id);
    let title;
    let data;
    if (kind === 'quiz' || kind === 'map') {
      const made = await (kind === 'quiz' ? quizForNote : mapForNote)({ user, note, material, instructions });
      title = made.title;
      data = { ref: made.id };
    } else {
      const def = KINDS[kind];
      const request = `${def.build(note)}
${SOURCE_RULE(material)}
Scrivi in italiano. Dai un titolo breve e specifico.
${instructions ? `Indicazioni dello studente: ${instructions}` : ''}`;
      const raw = await askJson([...material, { type: 'text', text: request }], { geminiSchema: toGemini(def.schema), schema: def.schema, userId: user.id, kind: `studio-${kind}` });
      data = def.normalize(raw);
      title = data.title || `${def.label}: ${note.title}`;
    }
    if (!db.prepare('SELECT 1 FROM studio_items WHERE id = ?').get(itemId)) return; // eliminato nel frattempo
    if (kind === 'audio' && config.geminiApiKey) {
      // la voce AI si prepara subito, così quando arriva la notifica l'audio parte al primo tocco
      try {
        await voiceFor(itemId, data);
      } catch (err) {
        console.warn('[Studio] voce AI rimandata al primo ascolto:', err?.message || err);
      }
    }
    if (!db.prepare('SELECT 1 FROM studio_items WHERE id = ?').get(itemId)) { fs.rmSync(voiceFile(itemId), { force: true }); return; }
    setDone.run(String(title).slice(0, 150), JSON.stringify(data), itemId);
    scheduleBackup();
    const item = db.prepare('SELECT * FROM studio_items WHERE id = ?').get(itemId);
    notify([user.id], { kind: 'studio', title: `✨ Pronto: ${item.title}`, body: `${KINDS[kind].label} da "${note.title}"`, url: linkOf(item, data) });
  } catch (err) {
    console.error(`[Studio ${kind}]`, err?.message || err);
    const message = friendlyAiError(err, user);
    db.prepare("UPDATE studio_items SET status = 'error', error = ?, updated_at = datetime('now') WHERE id = ?").run(message.slice(0, 500), itemId);
    if (db.prepare('SELECT 1 FROM studio_items WHERE id = ?').get(itemId)) {
      notify([user.id], { kind: 'studio', title: `Non riuscito: ${KINDS[kind].label}`, body: message.slice(0, 200), url: `#/appunto/${note.id}?tab=studio` });
    }
  }
}

// Voce AI dell'audio: file WAV generato da Gemini alla prima richiesta e tenuto sul disco del server.
// Se il server riparte senza il file, viene rigenerato quando qualcuno lo ascolta di nuovo.
const VOICE_DIR = path.join(config.dataDir, 'studio-audio');
function voiceFile(id) { return path.join(VOICE_DIR, `${Number(id)}.wav`); }
const voiceJobs = new Map();

/** Prepara (una sola volta per contenuto, anche con richieste contemporanee) il file della voce AI. */
function voiceFor(id, data) {
  let job = voiceJobs.get(id);
  if (!job) {
    job = makeVoice(id, data).finally(() => voiceJobs.delete(id));
    voiceJobs.set(id, job);
  }
  return job;
}

async function makeVoice(id, { lines }) {
  const row = { id };
  const wav = await speakDialogue(lines.map((l) => ({ speaker: l.speaker === 'B' ? 'Luca' : 'Sara', text: l.text })));
  fs.mkdirSync(VOICE_DIR, { recursive: true });
  const tmp = `${voiceFile(row.id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, wav);
  fs.renameSync(tmp, voiceFile(row.id));
}

const router = Router();
router.use(requireAuth);

const ownAudio = (req) => {
  const row = db.prepare("SELECT * FROM studio_items WHERE id = ? AND kind = 'audio' AND status = 'ready'").get(Number(req.params.id));
  return row && (row.user_id === req.user.id || hasRole(req.user, 'owner')) ? row : null;
};

router.post('/:id/voice', async (req, res) => {
  const row = ownAudio(req);
  if (!row) return res.status(404).json({ error: 'Audio non trovato.' });
  if (fs.existsSync(voiceFile(row.id))) return res.json({ ready: true });
  if (!config.geminiApiKey) return res.status(503).json({ error: 'La voce AI richiede la chiave di Google Gemini.' });
  if (!voiceJobs.has(row.id)) {
    const blocked = aiUnavailableReason(req.user);
    if (blocked) return res.status(config503(blocked)).json({ error: blocked });
    db.prepare('INSERT INTO ai_requests (user_id, kind) VALUES (?, ?)').run(req.user.id, 'voice');
  }
  try {
    await voiceFor(row.id, JSON.parse(row.data));
    res.json({ ready: true });
  } catch (err) {
    console.error('[Studio] voce AI non riuscita:', err?.message || err);
    res.status(err?.status === 429 ? 429 : 502).json({ error: friendlyAiError(err, req.user) });
  }
});

router.get('/:id/voice.wav', (req, res) => {
  const row = ownAudio(req);
  if (!row || !fs.existsSync(voiceFile(row.id))) return res.status(404).json({ error: 'Audio non trovato.' });
  res.set('Cache-Control', 'private, max-age=86400');
  res.sendFile(voiceFile(row.id));
});

router.get('/', (req, res) => {
  const noteId = Number(req.query.noteId);
  const rows = Number.isInteger(noteId) && noteId > 0
    ? db.prepare('SELECT * FROM studio_items WHERE user_id = ? AND note_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id, noteId)
    : db.prepare('SELECT * FROM studio_items WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id);
  const items = rows.map((r) => publicItem(r));
  // mappe create prima dello Studio (o dalla pagina della mappa): compaiono anche loro nell'elenco
  if (Number.isInteger(noteId) && noteId > 0) {
    const linked = new Set(rows.filter((r) => r.kind === 'map' && r.data).map((r) => JSON.parse(r.data).ref));
    const maps = db.prepare('SELECT id, title, created_at, updated_at FROM concept_maps WHERE user_id = ? AND note_id = ? ORDER BY updated_at DESC')
      .all(req.user.id, noteId).filter((m) => !linked.has(m.id));
    for (const m of maps) {
      items.push({ id: `map-${m.id}`, note_id: noteId, kind: 'map', label: KINDS.map.label, title: m.title, status: 'ready', error: null,
        created_at: m.created_at, updated_at: m.updated_at, link: `#/mappa/${m.id}`, legacy: true });
    }
  }
  res.json({ items });
});

router.get('/:id', (req, res) => {
  const row = db.prepare('SELECT s.*, n.title AS note_title FROM studio_items s LEFT JOIN notes n ON n.id = s.note_id WHERE s.id = ?').get(Number(req.params.id));
  if (!row || (row.user_id !== req.user.id && !hasRole(req.user, 'owner'))) return res.status(404).json({ error: 'Contenuto non trovato.' });
  res.json({ item: publicItem(row, true) });
});

router.post('/', (req, res) => {
  const kind = String(req.body?.kind || '');
  if (!KINDS[kind]) return res.status(400).json({ error: 'Strumento non valido.' });
  const note = getNote(Number(req.body?.noteId));
  if (!note) return res.status(404).json({ error: 'Appunto non trovato.' });
  const blocked = aiUnavailableReason(req.user);
  if (blocked) return res.status(config503(blocked)).json({ error: blocked });
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM studio_items WHERE user_id = ? AND status = 'pending'").get(req.user.id);
  if (n >= MAX_PENDING_PER_USER) return res.status(429).json({ error: `Hai già ${n} contenuti in preparazione: aspetta che ne finisca almeno uno.` });

  const instructions = str(req.body?.instructions, 1000);
  const { lastInsertRowid } = db.prepare('INSERT INTO studio_items (user_id, note_id, kind, title, instructions) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, note.id, kind, `${KINDS[kind].label}: ${note.title}`.slice(0, 150), instructions);
  const id = Number(lastInsertRowid);
  runJob(id, req.user, note, kind, instructions);
  res.status(202).json({ item: publicItem(db.prepare('SELECT * FROM studio_items WHERE id = ?').get(id)) });
});

router.delete('/:id', (req, res) => {
  const row = db.prepare('SELECT user_id FROM studio_items WHERE id = ?').get(Number(req.params.id));
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'Contenuto non trovato.' });
  db.prepare('DELETE FROM studio_items WHERE id = ?').run(Number(req.params.id));
  fs.rmSync(voiceFile(req.params.id), { force: true });
  res.json({ ok: true });
});

const config503 = (message) => (/limite/.test(message) ? 429 : 503);

export default router;
