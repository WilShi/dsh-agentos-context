// Normalize the official LoCoMo dataset into session-level memories + retrieval questions.
// Dataset: https://github.com/snap-research/locomo/blob/main/data/locomo10.json
// Evidence ids look like "D3:7" (D<session>:<turn>) and occasionally arrive as
// "D8:6; D9:17" / "D9:1 D4:4 D4:6" / "D:11:26" (6 malformed entries in locomo10.json),
// so parsing must be tolerant instead of trusting the field shape.

export const CATEGORY_NAMES = Object.freeze({
  1: 'multi-hop',
  2: 'temporal',
  3: 'open-domain',
  4: 'single-hop',
  5: 'adversarial',
});

const DIA_RE = /D(\d+):(\d+)/gu;
const SESSION_KEY_RE = /^session_(\d+)$/u;

export function splitEvidence(evidence) {
  const ids = [];
  const list = Array.isArray(evidence) ? evidence : [];
  for (const raw of list) {
    const text = String(raw ?? '');
    for (const match of text.matchAll(DIA_RE)) ids.push('D' + match[1] + ':' + match[2]);
  }
  return [...new Set(ids)];
}

export function sessionNumberOfDiaId(diaId) {
  const match = /^D(\d+):/u.exec(String(diaId));
  return match ? Number(match[1]) : null;
}

export function sessionMemoryId(sampleId, sessionNumber) {
  return sampleId + '#session-' + sessionNumber;
}

export function buildSample(sample, options = {}) {
  const includeAdversarial = options.includeAdversarial === true;
  const sampleId = String(sample.sample_id ?? 'unknown');
  const conversation = sample.conversation ?? {};
  const sessions = [];
  let speakers = [];

  const sessionNumbers = Object.keys(conversation)
    .map((key) => {
      const match = SESSION_KEY_RE.exec(key);
      return match ? Number(match[1]) : null;
    })
    .filter((value) => value !== null)
    .sort((a, b) => a - b);

  for (const sessionNumber of sessionNumbers) {
    const turns = Array.isArray(conversation['session_' + sessionNumber]) ? conversation['session_' + sessionNumber] : [];
    const dateText = String(conversation['session_' + sessionNumber + '_date_time'] ?? '');
    const lines = turns.map((turn) => '[' + String(turn.dia_id ?? '') + '] ' + String(turn.speaker ?? '') + ': ' + String(turn.text ?? ''));
    const content = ('Session ' + sessionNumber + (dateText ? ' (' + dateText + ')' : '') + '\n' + lines.join('\n')).trim();
    sessions.push({
      sessionNumber,
      sessionId: sessionMemoryId(sampleId, sessionNumber),
      dateText,
      turnCount: turns.length,
      content,
      diaIds: turns.map((turn) => String(turn.dia_id ?? '')),
      speakers: [...new Set(turns.map((turn) => String(turn.speaker ?? '')))],
    });
    speakers = [...new Set(speakers.concat(turns.map((turn) => String(turn.speaker ?? ''))))];
  }

  const knownSessions = new Set(sessions.map((session) => session.sessionNumber));
  const questions = [];
  const qa = Array.isArray(sample.qa) ? sample.qa : [];
  qa.forEach((item, index) => {
    const category = Number(item.category);
    if (!Number.isFinite(category)) return;
    if (category === 5 && !includeAdversarial) return;
    const evidenceDiaIds = splitEvidence(item.evidence);
    const goldSessions = [...new Set(evidenceDiaIds.map(sessionNumberOfDiaId).filter((value) => value !== null && knownSessions.has(value)))].sort((a, b) => a - b);
    if (!goldSessions.length) return; // 4 questions carry no evidence at all
    questions.push({
      questionId: sampleId + ':q' + index,
      question: String(item.question ?? ''),
      answer: item.answer,
      adversarialAnswer: item.adversarial_answer,
      category,
      categoryName: CATEGORY_NAMES[category] ?? ('category-' + category),
      evidenceDiaIds,
      goldSessions,
      multiSession: goldSessions.length > 1,
    });
  });

  return { sampleId, speakers, sessions, questions };
}

export function buildDataset(dataset, options = {}) {
  const fetchedAt = options.fetchedAt ?? null;
  const samples = dataset.map((sample) => buildSample(sample, options));
  const sessionCount = samples.reduce((sum, sample) => sum + sample.sessions.length, 0);
  const questionCount = samples.reduce((sum, sample) => sum + sample.questions.length, 0);
  return {
    samples,
    stats: {
      sampleCount: samples.length,
      sessionCount,
      questionCount,
      fetchedAt,
      includeAdversarial: options.includeAdversarial === true,
    },
  };
}

export async function loadLocomoFile(filePath, options = {}) {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(filePath, 'utf8');
  const raw = JSON.parse(text);
  return buildDataset(raw, options);
}
