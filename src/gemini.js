// Client minimale per l'API di Google Gemini (chiave gratuita da Google AI Studio).
import { config } from './config.js';

export class GeminiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const headers = () => ({ 'Content-Type': 'application/json', 'x-goog-api-key': config.geminiApiKey });

// Modelli in ordine di preferenza: veloci e con piano gratuito. I modelli più nuovi a volte hanno
// quota gratuita zero, quindi se uno fallisce per quota o perché non esiste si passa al successivo.
// Le versioni "lite" hanno capacità separata: se le altre sono sovraccariche spesso rispondono ancora.
const PREFERRED = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.0-flash', 'gemini-2.0-flash-lite'];
const MAX_ATTEMPTS = 6;
// Se tutti i modelli sono sovraccarichi si aspetta un po' e si fa un altro giro (picchi di richieste brevi).
const ROUNDS = 2;
const ROUND_DELAY_MS = 4000;
let workingModel = null;
let listed = null; // { at, ids }

async function availableModels() {
  if (listed && Date.now() - listed.at < 3600_000) return listed.ids;
  try {
    const res = await fetch(`${config.geminiApiBase}/v1beta/models?pageSize=1000`, { headers: headers() });
    if (!res.ok) return null;
    const { models = [] } = await res.json();
    const ids = models
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, ''));
    listed = { at: Date.now(), ids };
    return ids;
  } catch {
    return null; // rete assente: si provano i modelli noti
  }
}

/** Elenco dei modelli da provare, dal migliore al meno preferito. */
export async function candidateModels() {
  const ids = await availableModels();
  const extra = (ids || [])
    .filter((id) => /^gemini-\d+(\.\d+)?-flash(-lite)?(-preview)?$/.test(id))
    .sort((x, y) => parseFloat(y.slice(7)) - parseFloat(x.slice(7)));
  const ordered = [config.geminiModel, workingModel, ...PREFERRED.filter((m) => !ids || ids.includes(m)), ...extra];
  return [...new Set(ordered.filter(Boolean))].slice(0, MAX_ATTEMPTS);
}

export const currentModel = () => workingModel;

// Errori per cui ha senso riprovare con un altro modello (quota, modello inesistente o sovraccarico).
const retryable = (err) => [404, 429, 500, 503].includes(err.status)
  || (err.status === 400 && /model|not (found|supported)/i.test(err.message) && !/api key/i.test(err.message));

/** Esegue fn(modello) provando i modelli candidati finché uno funziona. */
async function withModels(fn) {
  let lastErr;
  for (let round = 0; round < ROUNDS; round++) {
    if (round > 0) {
      // un altro giro solo se il problema era il sovraccarico (non per chiave errata o richiesta non valida)
      if (!lastErr || ![429, 500, 503].includes(lastErr.status)) break;
      console.warn(`[Gemini] tutti i modelli occupati, nuovo tentativo tra ${ROUND_DELAY_MS / 1000} s`);
      await new Promise((r) => setTimeout(r, ROUND_DELAY_MS));
    }
    for (const model of await candidateModels()) {
      try {
        const result = await fn(model);
        if (workingModel !== model) console.log(`🤖 Gemini: uso il modello ${model}`);
        workingModel = model;
        return result;
      } catch (err) {
        lastErr = err;
        if (!(err instanceof GeminiError) || !retryable(err)) throw err;
        console.warn(`[Gemini] ${model} non disponibile (${err.status}): ${err.message.slice(0, 160)}`);
        if (workingModel === model) workingModel = null;
      }
    }
  }
  throw lastErr || new GeminiError('Nessun modello Gemini disponibile.', 503);
}

/** Converte i blocchi nel formato usato dal sito (testo, PDF, immagini) nelle "parts" di Gemini. */
function toParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  return content.map((b) => {
    if (b.type === 'text') return { text: b.text };
    if (b.type === 'document' || b.type === 'image') return { inlineData: { mimeType: b.source.media_type, data: b.source.data } };
    throw new Error(`blocco non supportato: ${b.type}`);
  });
}

function body({ system, messages, generationConfig }) {
  return JSON.stringify({
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: toParts(m.content) })),
    ...(generationConfig ? { generationConfig } : {}),
  });
}

/** fetch verso Gemini: gli errori di rete diventano GeminiError, così si prova il modello successivo. */
async function call(url, options) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new GeminiError(`connessione con Gemini non riuscita (${err?.cause?.code || err?.message || err})`, 503);
  }
}

async function check(res) {
  if (res.ok) return;
  const data = await res.json().catch(() => ({}));
  throw new GeminiError(data.error?.message || res.statusText, res.status);
}

const textOf = (chunk) => (chunk.candidates?.[0]?.content?.parts || []).map((p) => (p.thought ? '' : p.text || '')).join('');

/** Risposta in streaming: chiama onText per ogni pezzo di testo. Restituisce il motivo di fine. */
export async function streamChat({ system, messages, onText, signal }) {
  const res = await withModels(async (model) => {
    const r = await call(`${config.geminiApiBase}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: headers(), body: body({ system, messages }), signal,
    });
    await check(r);
    return r;
  });
  const decoder = new TextDecoder();
  let buffer = '';
  let finishReason = null;
  let blocked = null;
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        let data;
        try {
          data = JSON.parse(line.slice(5));
        } catch {
          continue;
        }
        const text = textOf(data);
        if (text) onText(text);
        finishReason = data.candidates?.[0]?.finishReason || finishReason;
        blocked = data.promptFeedback?.blockReason || blocked;
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new GeminiError(`risposta di Gemini interrotta (${err?.cause?.code || err?.message || err})`, 503);
  }
  return { finishReason: blocked ? 'SAFETY' : finishReason };
}

/** Risposta in JSON che rispetta lo schema indicato. */
export async function generateJson({ messages, schema }) {
  const res = await withModels(async (model) => {
    const r = await call(`${config.geminiApiBase}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: headers(),
      body: body({ messages, generationConfig: { responseMimeType: 'application/json', responseSchema: schema } }),
    });
    await check(r);
    return r;
  });
  const data = await res.json();
  const finish = data.candidates?.[0]?.finishReason;
  if (data.promptFeedback?.blockReason || finish === 'SAFETY' || finish === 'PROHIBITED_CONTENT') {
    throw new GeminiError('bloccato dai filtri di sicurezza', 422);
  }
  if (finish === 'MAX_TOKENS') throw new GeminiError('risposta troppo lunga', 413);
  const text = textOf(data);
  if (!text.trim()) throw new GeminiError(`risposta vuota da Gemini (${finish || 'nessun motivo'})`, 502);
  return JSON.parse(text);
}

/** Prova veloce della chiave (usata dal pulsante "Prova l'AI" dell'area riservata). */
export async function ping() {
  const res = await withModels(async (model) => {
    const r = await call(`${config.geminiApiBase}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', headers: headers(), body: body({ messages: [{ role: 'user', content: 'Rispondi solo con: OK' }] }),
    });
    await check(r);
    return r;
  });
  const data = await res.json();
  return { model: workingModel, reply: textOf(data).trim().slice(0, 100) };
}

// ---------- Voce: sintesi vocale naturale di Gemini (dialogo a due voci) ----------
const TTS_MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-flash-tts', 'gemini-2.5-pro-preview-tts'];
export const TTS_VOICES = { Sara: 'Aoede', Luca: 'Charon' };

/** Intestazione WAV per audio PCM 16 bit mono. */
function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Riduce la frequenza (es. 24 → 16 kHz): per la voce basta e il file pesa un terzo in meno. */
function resample(pcm, from, to) {
  if (from <= to) return pcm;
  const n = Math.floor((pcm.length / 2) * to / from);
  const out = Buffer.alloc(n * 2);
  const last = pcm.length / 2 - 1;
  for (let i = 0; i < n; i++) {
    const x = i * from / to;
    const k = Math.floor(x);
    const f = x - k;
    const a = pcm.readInt16LE(Math.min(k, last) * 2);
    const b = pcm.readInt16LE(Math.min(k + 1, last) * 2);
    out.writeInt16LE(Math.round(a + (b - a) * f), i * 2);
  }
  return out;
}

/**
 * Legge un dialogo con due voci naturali. lines: [{ speaker: 'Sara'|'Luca', text }].
 * Restituisce un file WAV (Buffer).
 */
export async function speakDialogue(lines) {
  const script = lines.map((l) => `${l.speaker}: ${l.text}`).join('\n');
  const prompt = `Leggi in italiano questo dialogo tra due studenti che ripassano insieme, con tono naturale, vivace e amichevole, come in un podcast:\n\n${script}`;
  let lastErr;
  for (const model of TTS_MODELS) {
    try {
      const r = await call(`${config.geminiApiBase}/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              multiSpeakerVoiceConfig: {
                speakerVoiceConfigs: Object.entries(TTS_VOICES).map(([speaker, voiceName]) => ({ speaker, voiceConfig: { prebuiltVoiceConfig: { voiceName } } })),
              },
            },
          },
        }),
        signal: AbortSignal.timeout(240_000),
      });
      await check(r);
      const data = await r.json();
      const part = (data.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
      if (!part) throw new GeminiError(`nessun audio nella risposta (${data.candidates?.[0]?.finishReason || 'senza motivo'})`, 502);
      const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType || '')?.[1]) || 24000;
      return wav(resample(Buffer.from(part.inlineData.data, 'base64'), rate, 16000), Math.min(rate, 16000));
    } catch (err) {
      lastErr = err;
      if (err?.name === 'TimeoutError') { lastErr = new GeminiError('la voce AI ci ha messo troppo', 504); continue; }
      if (!(err instanceof GeminiError) || !retryable(err)) throw err;
      console.warn(`[Gemini TTS] ${model} non disponibile (${err.status}): ${err.message.slice(0, 160)}`);
    }
  }
  throw lastErr;
}
