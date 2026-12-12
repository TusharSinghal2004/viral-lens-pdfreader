function tailOverlap(text: string, overlapChars: number): string {
  if (text.length <= overlapChars) return '';
  const start = text.length - overlapChars;
  const boundary = text.indexOf(' ', start);
  return boundary > 0 && boundary < text.length - 1 ? text.slice(boundary + 1) : '';
}

export function chunkPageLines(
  lines: { text: string; table: boolean }[],
  targetChars = 750,
  overlapChars = 140,
): string[] {
  const chunks: string[] = [];
  let block = '';
  let carry = '';
  const flush = () => {
    const trimmed = block.trim();
    if (trimmed && trimmed !== chunks.at(-1)) chunks.push(trimmed);
    carry = tailOverlap(trimmed, overlapChars);
    block = '';
  };
  for (const line of lines) {
    const text = line.text.trim();
    if (!text) continue;
    if (line.table) {
      flush();
      carry = '';
      chunks.push(text);
      continue;
    }
    if (!block && carry) block = carry;
    if (block && block.length + 1 + text.length > targetChars) {
      flush();
      block = carry ? carry + ' ' + text : text;
    } else {
      block += (block ? ' ' : '') + text;
    }
  }
  flush();
  return chunks;
}
const stopWords = new Set('a an the is are was were what which who when how much many does do did of for in on to at by from with can you me my it its this that and or given received please'.split(' '));

export function searchTerms(text: string, limit = 24) {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length > 1 && !stopWords.has(word))
    .map(word => /^(?:interns|interned|interning|internship|internships)$/.test(word) ? 'intern' : word))].slice(0, limit);
}
