// Voice: spoken search ("take me to the dustbin") with the Web Speech API, and spoken turn-by-turn guidance
// with speechSynthesis. Both are optional; the UI hides them where the browser lacks the API.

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
    try { rec.start(); } catch { o.onError?.('busy'); }
  };
  L.stop = () => { try { rec?.stop(); } catch { /* already stopped */ } };
  return L;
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
