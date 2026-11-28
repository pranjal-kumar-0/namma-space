// Voice: spoken search ("take me to the dustbin") and spoken turn-by-turn guidance with speechSynthesis.
// Search uses the browser's Web Speech API where it works (Chrome, Edge, Safari). Where it is missing (Firefox)
// or blocked (Brave refuses Google's speech service with a 'network' error) it records the phrase with
// MediaRecorder and the server transcribes it (POST /api/transcribe). Guidance is hidden where speechSynthesis is missing.

// ---------------------------------------------------------------- phrase parsing
// What was said -> {query, intent: 'go' | 'find'}. The query keeps "nearest ..." so search ranks by distance.
const POLITE = /^(?:(?:hey|ok|okay|hi)\s+)?(?:(?:please|can you|could you|would you|will you)\s+)*/;
const RULES = [
  [/^(?:take|bring|guide|lead|walk|get|show)\s+me\s+(?:the\s+way\s+)?(?:to|towards|toward)\s+(.+)/, 'go'],
  [/^(?:navigate|directions?|route|go|head|walk|way)(?:\s+me)?\s+(?:to|towards|toward|for)\s+(.+)/, 'go'],
  [/^how\s+(?:do|can|would|should)\s+i\s+(?:get|go|walk)\s+to\s+(.+)/, 'go'],
  [/^i\s+(?:want|need|would like|'d like|wanna)\s+(?:to\s+)?(?:go|get|walk)\s+to\s+(.+)/, 'go'],
  [/^(?:i\s+(?:need|want|am looking for|'m looking for)\s+)(.+)/, 'go'],
  [/^(?:where(?:'s|\s+is|\s+are|\s+can\s+i\s+find)|find(?:\s+me)?|locate|show(?:\s+me)?|search(?:\s+for)?|look\s+for)\s+(.+)/, 'find'],
  [/^((?:nearest|closest)\s+.+)/, 'go'],
];
export function parseVoice(raw) {
  let t = String(raw).toLowerCase().replace(/[“”"?!.,]/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(POLITE, '');
  let intent = 'find';
  for (const [re, kind] of RULES) {
    const m = t.match(re);
    if (m) { t = m[1]; intent = kind; break; }
  }
  t = t.replace(/\s+(?:please|for me|now|thanks|thank you)$/, '')
    .replace(/^(?:the|a|an|my|our|some)\s+/, '')
    .replace(/^((?:nearest|closest)\s+)(?:the|a|an)\s+/, '$1')
    .replace(/\s+(?:is|are)$/, '')
    .trim();
  return { query: t, intent };
}

// ---------------------------------------------------------------- recognition
export const canListen = () => !!(window.SpeechRecognition || window.webkitSpeechRecognition);

// One utterance per start(). o: {onStart, onInterim(text), onFinal(text), onEnd, onError(code)}
export function createListener(o) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  let rec = null, gotFinal = false;
  const L = { active: false };
  L.start = () => {
    if (L.active) return;
    rec = new SR();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    gotFinal = false;
    rec.onstart = () => { L.active = true; o.onStart?.(); };
    rec.onresult = (e) => {
      let text = '', final = false;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
        if (e.results[i].isFinal) final = true;
      }
      if (final && !gotFinal) { gotFinal = true; o.onFinal?.(text.trim()); } else if (!final) o.onInterim?.(text);
    };
    rec.onerror = (e) => o.onError?.(e.error || 'error');
    rec.onend = () => { L.active = false; o.onEnd?.(gotFinal); };
    try { rec.start(); } catch { o.onError?.('busy'); o.onEnd?.(false); }
  };
  L.stop = () => { try { rec?.stop(); } catch { /* already stopped */ } };
  return L;
}

// ---------------------------------------------------------------- recording fallback
export const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
const MIME = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm'];
const VAD = { minLevel: 0.015, floorMul: 2.5, silence: 1200, noSpeech: 5000, max: 6000, tick: 50 };

// Same callbacks as createListener, plus onLevel(level 0..1, ms) while recording and onTranscribing().
// Records until ~1.2 s of silence after speech, 6 s, or stop(); then posts the clip to the server.
export function createRecorder(o, url = '/api/transcribe') {
  if (!canRecord()) return null;
  const L = { active: false };
  let run = 0, cur = null;
  const finish = (r, heard) => {           // exactly once per run: release everything, then onEnd
    if (r.done) return;
    r.done = true;
    clearInterval(r.timer);
    r.stream?.getTracks().forEach((t) => t.stop());
    r.ctx?.close().catch(() => {});
    if (cur === r) { cur = null; L.active = false; }
    o.onEnd?.(heard);
  };
  const fail = (r, code) => { if (!r.done) { o.onError?.(code); finish(r, false); } };
  const send = async (r) => {
    const type = (r.rec.mimeType || r.chunks[0]?.type || 'audio/webm').split(';')[0];
    const blob = new Blob(r.chunks, { type });
    if (blob.size < 800 || r.peak < 0.004) return fail(r, 'no-speech');
    o.onTranscribing?.();
    r.abort = new AbortController();
    const timeout = setTimeout(() => r.abort.abort(), 30000);
    try {
      const res = await fetch(url, { method: 'POST', body: blob, headers: { 'Content-Type': type }, signal: r.abort.signal });
      if (r.done) return;
      if (!res.ok) return fail(r, res.status === 503 || res.status === 429 ? 'busy' : res.status === 413 ? 'too-long' : 'server');
      const text = String((await res.json()).text || '').trim();
      if (r.done) return;
      if (!text) return fail(r, 'no-speech');
      o.onFinal?.(text);
      finish(r, true);
    } catch {
      fail(r, r.cancelled ? 'aborted' : r.abort.signal.aborted ? 'busy' : 'network');
    } finally { clearTimeout(timeout); }
  };
  L.start = async () => {
    if (L.active) return;
    const r = cur = { id: ++run, chunks: [], peak: 0, done: false };
    L.active = true;
    try {
      r.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (e) {
      return fail(r, e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'not-allowed'
        : e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError' ? 'no-mic' : 'audio-capture');
    }
    if (r.done) return r.stream.getTracks().forEach((t) => t.stop());   // cancelled while asking
    try {
      const mimeType = MIME.find((m) => MediaRecorder.isTypeSupported?.(m));
      r.rec = new MediaRecorder(r.stream, mimeType ? { mimeType } : undefined);
    } catch { return fail(r, 'audio-capture'); }
    r.rec.ondataavailable = (e) => { if (e.data?.size) r.chunks.push(e.data); };
    r.rec.onstop = () => { if (!r.done && !r.cancelled) send(r); };
    r.rec.onerror = () => fail(r, 'audio-capture');
    // level meter + voice activity: RMS against a running noise floor
    let an = null, buf = null;
    try {
      r.ctx = new (window.AudioContext || window.webkitAudioContext)();
      r.ctx.resume?.().catch(() => {});
      an = r.ctx.createAnalyser();
      an.fftSize = 1024;
      buf = new Float32Array(an.fftSize);
      r.ctx.createMediaStreamSource(r.stream).connect(an);
    } catch { an = null; }
    const t0 = performance.now();
    let floor = 0.01, spoke = false, lastLoud = t0;
    r.timer = setInterval(() => {
      const now = performance.now(), ms = now - t0;
      let rms = 0;
      if (an) {
        an.getFloatTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
        rms = Math.sqrt(rms / buf.length);
      }
      r.peak = an ? Math.max(r.peak, rms) : 1;
      const loud = rms > Math.max(VAD.minLevel, floor * VAD.floorMul);
      if (loud) { lastLoud = now; if (ms > 150) spoke = true; } else floor = floor * 0.95 + rms * 0.05;
      o.onLevel?.(Math.min(1, rms * 8), ms);
      if (ms >= VAD.max || (spoke && now - lastLoud > VAD.silence) || (!spoke && ms > VAD.noSpeech)) L.stop();
    }, VAD.tick);
    try { r.rec.start(250); } catch { return fail(r, 'audio-capture'); }
    o.onStart?.();
  };
  // Stop recording and transcribe what was said (a click while transcribing cancels instead).
  L.stop = () => {
    const r = cur;
    if (!r) return;
    if (r.rec?.state === 'recording') { clearInterval(r.timer); r.rec.stop(); r.stream?.getTracks().forEach((t) => t.stop()); }
    else L.cancel();
  };
  L.cancel = () => {
    const r = cur;
    if (!r) return;
    r.cancelled = true;
    try { if (r.rec?.state === 'recording') r.rec.stop(); } catch { /* already stopped */ }
    r.abort?.abort();
    finish(r, false);
  };
  return L;
}

// ---------------------------------------------------------------- search input: Web Speech, else recording
// Uses the Web Speech API first; if it is missing, blocked or never starts, switches to the recorder for the
// rest of the session (and retries the same tap with it, so one click still works).
const FALLBACK_ERRORS = new Set(['network', 'not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported']);
const FB_KEY = 'room3d.voiceRecord';
export function createVoiceInput(o) {
  const rec = createRecorder(o);
  let useRec = !canListen();
  try { if (sessionStorage.getItem(FB_KEY) === '1') useRec = true; } catch { /* storage off */ }
  if (!rec) useRec = false;
  let started = false, switching = false, pending = false, stopped = false;   // pending: start() called, onEnd not yet
  const sr = canListen() ? createListener({
    ...o,
    onStart: () => { started = true; o.onStart?.(); },
    onError: (code) => {
      if (rec && (FALLBACK_ERRORS.has(code) || code === 'busy')) switching = true;
      else o.onError?.(code);
    },
    onEnd: (heard) => {
      pending = false;
      if (!heard && rec && !started && !switching && !stopped) switching = true;   // ended without ever starting
      if (!switching) return o.onEnd?.(heard);
      switching = false;
      useRec = true;
      try { sessionStorage.setItem(FB_KEY, '1'); } catch { /* storage off */ }
      rec.start();
    },
  }) : null;
  if (!sr && !rec) return null;
  const V = {
    get active() { return useRec ? rec.active : pending || !!sr?.active; },
    get mode() { return useRec || !sr ? 'record' : 'speech'; },
    start() {
      if (useRec || !sr) return rec.start();
      started = switching = stopped = false; pending = true;
      sr.start();
    },
    stop() { if (useRec || !sr) rec.stop(); else { stopped = true; sr.stop(); } },
    cancel() { if (useRec || !sr) rec.cancel(); else { stopped = true; sr.stop(); } },
  };
  return V;
}

// ---------------------------------------------------------------- guidance
export const canSpeak = () => 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
export function say(text, { interrupt = false } = {}) {
  if (!canSpeak()) return;
  if (interrupt) speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en';
  u.rate = 1.02;
  speechSynthesis.speak(u);
}
export const spokenDist = (m) => {
  if (m < 1) return 'less than a metre';
  const n = Math.round(m);
  return `${n} ${n === 1 ? 'metre' : 'metres'}`;
};
