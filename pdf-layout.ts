type Fragment = { str: string; transform: number[]; width: number };
type Cell = { x: number; end: number; text: string };
type Line = { y: number; cells: Cell[] };
type Structure = { role?: string; id?: string; rowSpan?: number; colSpan?: number; children?: Structure[] };
type MarkedItem = Fragment | { type: string; id?: string };

export function taggedBlocks(tree: Structure | null, items: MarkedItem[]) {
  const fragments = new Map<string, Fragment[]>();
  const active: (string | undefined)[] = [];
  for (const item of items) {
    if ('str' in item) {
      for (const id of active) {
        if (!id) continue;
        const group = fragments.get(id) ?? [];
        group.push(item);
        fragments.set(id, group);
      }
    } else if (item.type === 'endMarkedContent') active.pop();
    else if (item.type.startsWith('beginMarkedContent')) active.push(item.id);
  }
  const consumed = new Set<Fragment>();
  const blocks: { text: string; table: boolean }[] = [];
  function cellFragments(cell: Structure): Fragment[] {
    return cell.id ? fragments.get(cell.id) ?? [] : (cell.children ?? []).flatMap(cellFragments);
  }
  function visit(node: Structure) {
    if (node.role !== 'Table') {
      node.children?.forEach(visit);
      return;
    }
    const rows = (node.children ?? []).flatMap(part => part.role === 'TR' ? [part] :
      (part.children ?? []).filter(child => child.role === 'TR'));
    const headerCount = rows.findIndex(row => !row.children?.length || !row.children.every(cell => cell.role === 'TH'));
    if (headerCount < 1) return;
    const grid = rows.map(() => Array<Structure | undefined>(24));
    let width = 0;
    for (const [y, row] of rows.entries()) {
      let x = 0;
      for (const cell of row.children ?? []) {
        while (grid[y][x]) x++;
        const across = cell.colSpan ?? 1;
        const down = cell.rowSpan ?? 1;
        if (!Number.isInteger(across) || !Number.isInteger(down) || across < 1 ||
            down < 1 || x + across > 24 || y + down > grid.length) return;
        for (let dy = 0; dy < down; dy++) for (let dx = 0; dx < across; dx++) {
          if (grid[y + dy][x + dx]) return;
          grid[y + dy][x + dx] = cell;
        }
        x += across;
        width = Math.max(width, x);
      }
    }
    const text = (cell: Structure) => cellFragments(cell).map(item => item.str.trim()).filter(Boolean).join(' ');
    const labels = Array.from({ length: width }, (_, column) =>
      [...new Set(grid.slice(0, headerCount).flatMap(row => row[column] ? [text(row[column])] : []).filter(Boolean))].join(' / '));
    if (width < 2 || labels.some(label => !label)) return;
    const records = grid.slice(headerCount).map(row => {
      if (Array.from({ length: width }, (_, index) => row[index]).some(cell => !cell)) return null;
      const fields = new Map<Structure, string[]>();
      for (const [column, label] of labels.entries()) {
        const cell = row[column]!;
        fields.set(cell, [...(fields.get(cell) ?? []), label]);
      }
      return [...fields].flatMap(([cell, names]) => {
        const value = text(cell);
        return value ? [[...new Set(names)].join(' + ') + ': ' + value] : [];
      }).join(' | ');
    });
    if (records.some(record => record === null)) return;
    for (const cell of rows.flatMap(row => row.children ?? [])) {
      for (const item of cellFragments(cell)) consumed.add(item);
    }
    blocks.push(...records.flatMap(record => record ? [{ table: true, text: record }] : []));
  }
  if (tree) visit(tree);
  return { blocks, remaining: items.filter(item => 'str' in item && !consumed.has(item)) as Fragment[] };
}

export function pageBlocks(fragments: Fragment[]) {
  const lines: Line[] = [];
  const sorted = [...fragments].filter(item => item.str.trim())
    .sort((a, b) => b.transform[5] - a.transform[5]);
  for (const item of sorted) {
    const [,,,, x, y] = item.transform;
    let line = lines.at(-1);
    if (!line || Math.abs(line.y - y) > 2.5) {
      line = { y, cells: [] };
      lines.push(line);
    }
    line.cells.push({ x, end: x + item.width, text: item.str.trim() });
  }
  for (const line of lines) {
    const cells: Cell[] = [];
    for (const cell of line.cells.sort((a, b) => a.x - b.x)) {
      const previous = cells.at(-1);
      if (previous && cell.x - previous.end < 16) {
        previous.text += ' ' + cell.text;
        previous.end = Math.max(previous.end, cell.end);
      } else cells.push(cell);
    }
    line.cells = cells;
  }
  const result: { text: string; table: boolean }[] = [];
  const monthYear = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{4}\b/i;
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i];
    const columns = header.cells;
    const employer = lines[i + 1];
    if (columns.length === 2 && /\b(?:intern|internship)\b/i.test(columns[0].text) && monthYear.test(columns[1].text) &&
        employer?.cells.length === 1 && header.y - employer.y <= 24 &&
        Math.abs(employer.cells[0].x - columns[0].x) <= 12 && !monthYear.test(employer.cells[0].text)) {
      result.push({ table: false, text: columns[0].text + ' — ' + employer.cells[0].text + ' — ' + columns[1].text });
      i++;
      continue;
    }
    const rows: string[][] = [];
    let consumedLines = 0;
    if (columns.length >= 2 && columns.length <= 12 && columns.every(cell => /[a-z]/i.test(cell.text) && cell.text.length <= 80)) {
      for (let j = i + 1; j < lines.length; j++) {
        const row = lines[j];
        const gap = lines[j - 1].y - row.y;
        if (gap > 36 || !row.cells.length) break;
        const aligned = columns.map(() => '');
        let fits = true;
        for (const cell of row.cells) {
          const column = columns.findLastIndex((header, index) =>
            cell.x >= header.x - 10 && (index === 0 || cell.x > columns[index - 1].end + 10));
          if (column < 0 || aligned[column] || cell.end > (columns[column + 1]?.x ?? Infinity) + 8) {
            fits = false;
            break;
          }
          aligned[column] = cell.text;
        }
        if (!fits) break;
        if (aligned.every(Boolean)) rows.push(aligned);
        else if (!aligned[0] && rows.length && gap <= 15) {
          const previous = rows.at(-1)!;
          for (const [column, value] of aligned.entries()) if (value) previous[column] += ' ' + value;
        } else break;
        consumedLines++;
      }
    }
    if (rows.length >= 2 && rows.some(row => row.slice(1).some(cell => /\d/.test(cell)))) {
      for (const row of rows) {
        result.push({ table: true, text: row.map((cell, index) => columns[index].text + ': ' + cell).join(' | ') });
      }
      i += consumedLines;
    } else {
      result.push({ text: columns.map(cell => cell.text).join(' '), table: false });
    }
  }
  return result;
}
