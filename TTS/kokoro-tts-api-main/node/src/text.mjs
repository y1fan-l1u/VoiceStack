// Text normalisation + chunking (same policy as the Python service).
//
// Kokoro quality drops when a single segment is far longer than ~100 tokens,
// so every request is split into sentence-sized chunks before synthesis.

const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '…', '；', ';']);
const CLAUSE_END = new Set(['，', ',', '、', '：', ':', '—', '–']);
const SPEAKABLE = /[0-9A-Za-z\u4e00-\u9fff\uff21-\uff5a\uff10-\uff19]/;

export function normalize(text) {
  if (!text) return '';
  return String(text)
    .normalize('NFKC')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t\u00a0\u3000]+/g, ' ')
    .trim();
}

export function isSpeakable(text) {
  return SPEAKABLE.test(text || '');
}

function hardSplit(chunk, limit) {
  const out = [];
  let rest = chunk;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(' ', limit);
    if (cut <= limit / 2) cut = limit;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function splitBy(text, separators, limit) {
  const pieces = [];
  let buf = '';
  for (const char of text) {
    buf += char;
    if (separators.has(char) && buf.trim()) {
      pieces.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim()) pieces.push(buf.trim());

  const result = [];
  for (const piece of pieces) {
    if (piece.length <= limit) result.push(piece);
    else result.push(...hardSplit(piece, limit));
  }
  return result.filter(isSpeakable);
}

export function chunkText(text, limit = 120) {
  const normalized = normalize(text);
  if (!normalized) return [];

  const pieces = [];
  for (const paragraph of normalized.split('\n')) {
    if (!paragraph.trim()) continue;
    for (const sentence of splitBy(paragraph, SENTENCE_END, limit * 4)) {
      if (sentence.length <= limit) {
        if (isSpeakable(sentence)) pieces.push(sentence);
      } else {
        pieces.push(...splitBy(sentence, CLAUSE_END, limit));
      }
    }
  }

  const merged = [];
  for (const piece of pieces) {
    if (merged.length && merged[merged.length - 1].length + piece.length <= limit) {
      merged[merged.length - 1] += piece;
    } else {
      merged.push(piece);
    }
  }
  return merged.map((p) => p.trim()).filter((p) => p && isSpeakable(p));
}
