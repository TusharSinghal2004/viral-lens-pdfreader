// A small local vocabulary keeps paraphrase matching deterministic and offline.
const families = [
  ['reimbursement', 'allowance', 'reimburse', 'stipend'],
  ['deadline', 'due', 'cutoff'],
  ['limit', 'maximum', 'cap', 'ceiling'],
  ['price', 'cost', 'fee', 'charge'],
  ['duration', 'length', 'period'],
  ['cancel', 'terminate', 'cancellation', 'termination'],
  ['holiday', 'vacation', 'leave'],
  ['refund', 'repayment'],
  ['response', 'reply'],
  ['travel', 'trip'],
  ['employee', 'staff', 'worker'],
  ['renew', 'renewal', 'extend', 'extension'],
];
const aliases = new Map(families.flatMap(family => family.map(term => [term, family] as const)));
const quoted = (term: string) => '"' + term + '"';

export function searchQueries(keywords: string[]) {
  const lexical = keywords.map(quoted).join(' AND ');
  const expanded = keywords.map(term => {
    const family = aliases.get(term);
    return family ? '(' + family.map(quoted).join(' OR ') + ')' : quoted(term);
  }).join(' AND ');
  return lexical === expanded ? [lexical] : [lexical, expanded];
}

export function rankConcepts<T extends { quote: string }>(keywords: string[], candidates: T[]) {
  const concepts = (words: string[]) => new Set(words.map(word => aliases.get(word)?.[0] ?? word));
  const query = concepts(keywords);
  const ranked = candidates.map(result => {
    const document = concepts(result.quote.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
    const overlap = [...query].filter(term => document.has(term)).length;
    return { result, score: overlap / Math.sqrt(query.size * Math.max(document.size, 1)) };
  });
  return ranked.sort((a, b) => b.score - a.score).map(item => item.result);
}

export function hasTableLookup(quote: string, keywords: string[]) {
  const cells = quote.split(' | ').map(cell => cell.split(/:\s+/, 2));
  if (cells.length < 2 || !cells.every(cell => cell.length === 2)) return false;
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const labels = new Set(cells.flatMap(([label]) => words(label)));
  const primaryValue = new Set(words(cells[0][1]));
  return keywords.some(term => labels.has(term)) && keywords.some(term => primaryValue.has(term) && !labels.has(term));
}

export function fuseRanks<T extends { rowid: number }>(rankings: T[][], limit = 5) {
  const scores = new Map<number, { result: T; score: number }>();
  rankings.forEach((ranking, channel) => ranking.forEach((result, rank) => {
    const current = scores.get(result.rowid);
    const score = (channel === 0 ? 2 : 1) / (12 + rank);
    scores.set(result.rowid, { result, score: (current?.score ?? 0) + score });
  }));
  return [...scores.values()].sort((a, b) => b.score - a.score)
    .slice(0, limit).map(({ result }) => result);
}
