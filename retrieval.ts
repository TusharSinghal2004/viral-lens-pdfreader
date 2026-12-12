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
