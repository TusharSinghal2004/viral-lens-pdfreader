import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createApp } from '../server.ts';
import { taggedBlocks } from '../pdf-layout.ts';

test('tagged table merges headers and repeats the spanning row label', () => {
  const cell = (role: string, id: string, spans = {}) => ({ role, children: [{ id }], ...spans });
  const row = (...children: ReturnType<typeof cell>[]) => ({ role: 'TR', children });
  const tree = { role: 'Table', children: [
    row(cell('TH', 'group', { rowSpan: 2 }), cell('TH', 'fees', { colSpan: 2 })),
    row(cell('TH', 'standard'), cell('TH', 'rush')),
    row(cell('TH', 'north', { rowSpan: 2 }), cell('TD', 'a'), cell('TD', 'b')),
    row(cell('TD', 'c'), cell('TD', 'd')),
  ] };
  const items = Object.entries({
    group: 'Region', fees: 'Fees USD', standard: 'Standard', rush: 'Rush',
    north: 'North', a: '10.25', b: '15.50', c: '11.00', d: '16.75',
  }).flatMap(([id, str]) => [
    { type: 'beginMarkedContentProps', id },
    { str, transform: [1, 0, 0, 1, 0, 0], width: 10 },
    { type: 'endMarkedContent' },
  ]);
  const { blocks, remaining } = taggedBlocks(tree, items);
  assert.deepEqual(blocks.map(block => block.text), [
    'Region: North | Fees USD / Standard: 10.25 | Fees USD / Rush: 15.50',
    'Region: North | Fees USD / Standard: 11.00 | Fees USD / Rush: 16.75',
  ]);
  assert.deepEqual(remaining, []);
});

function pdf(value: string) {
  return makePdf(['General information about this handbook.', `The travel allowance is $ ${value} per day.`]
    .map(line => `BT /F1 12 Tf 72 700 Td (${line}) Tj ET`), 'handbook.pdf');
}

function makePdf(contents: string[], name: string) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${contents.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${contents.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contents.flatMap((stream, i) => {
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const start = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(start).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const body = new FormData();
  body.set('pdf', new Blob([file], { type: 'application/pdf' }), name);
  return body;
}

test('cited PDF evidence stays private and follows replacement and deletion', async t => {
  const { app, close } = createApp(':memory:');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); close(); });
  const address = server.address();
  assert(address && typeof address === 'object');
  const api = (route: string, cookie = '', method = 'GET', body?: FormData | object) => fetch(
    `http://127.0.0.1:${address.port}/api/${route}`, {
      method, headers: { cookie, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
  async function signup(name: string) {
    const response = await api('signup', '', 'POST', { email: name + '@example.org', password: 'test-password-123' });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  }
  const alice = await signup('alice');
  const bob = await signup('bob');
  assert.equal((await api('documents')).status, 401);
  const uploadStart = performance.now();
  const upload = await api('documents', alice, 'POST', pdf('125'));
  assert.equal(upload.status, 201, await upload.clone().text());
  t.diagnostic(`Two-page upload and indexing: ${(performance.now() - uploadStart).toFixed(1)} ms`);
  const doc = await upload.json();
  const file = `documents/${doc.id}/file?version=${doc.version}`;
  const question = { question: 'What is the travel allowance?' };
  assert.equal((await api(file, alice)).status, 200);
  assert.equal((await api(file, bob)).status, 404);
  assert.deepEqual(await (await api('documents', bob)).json(), []);
  assert.equal((await api(`documents/${doc.id}`, bob, 'PUT', pdf('99'))).status, 404);
  assert.equal((await api(`documents/${doc.id}`, bob, 'DELETE')).status, 404);
  assert.equal((await api('chat', bob, 'POST', { ...question, documentId: doc.id })).status, 404);
  assert.equal((await (await api('chat', bob, 'POST', question)).json()).status, 'insufficient');
  assert.equal((await (await api('chat', alice, 'POST', { question: 'What is the relocation budget?' })).json()).status, 'insufficient');
  const times = [];
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const answer = await (await api('chat', alice, 'POST', question)).json();
    times.push(performance.now() - start);
    assert.match(answer.passages[0].quote, /125 per day/);
    assert.equal(answer.passages[0].page, 2);
  }
  times.sort((a, b) => a - b);
  t.diagnostic(`Local HTTP chat p95, 25 requests: ${times[Math.ceil(times.length * 0.95) - 1].toFixed(1)} ms`);
  const endpoint = 'https://model.example.invalid/chat/completions';
  const savedEndpoint = process.env.RAG_ENDPOINT;
  const savedModel = process.env.RAG_MODEL;
  process.env.RAG_ENDPOINT = endpoint;
  process.env.RAG_MODEL = 'test-model';
  const realFetch = globalThis.fetch;
  let modelQuote = 'The travel allowance is $ 999 per day.';
  const mock = t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    input === endpoint
      ? Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify([{ index: 0, quote: modelQuote }]) } }] }))
      : realFetch(input, init));
  try {
    const rejected = await (await api('chat', alice, 'POST', question)).json();
    assert.match(rejected.passages[0].quote, /125 per day/);
    assert.doesNotMatch(rejected.passages[0].quote, /999/);
    modelQuote = '125 per day';
    const verified = await (await api('chat', alice, 'POST', question)).json();
    assert.equal(verified.passages[0].quote, modelQuote);
    assert.equal(verified.passages[0].page, 2);
  } finally {
    mock.mock.restore();
    if (savedEndpoint === undefined) delete process.env.RAG_ENDPOINT;
    else process.env.RAG_ENDPOINT = savedEndpoint;
    if (savedModel === undefined) delete process.env.RAG_MODEL;
    else process.env.RAG_MODEL = savedModel;
  }
  const replacement = await api(`documents/${doc.id}`, alice, 'PUT', pdf('180'));
  assert.equal(replacement.status, 200);
  const updated = await replacement.json();
  assert.notEqual(updated.version, doc.version);
  assert.equal((await api(file, alice)).status, 404);
  const current = await (await api('chat', alice, 'POST', question)).json();
  assert.match(current.passages[0].quote, /180 per day/);
  assert.equal(current.passages[0].version, updated.version);
  assert.equal((await api(`documents/${doc.id}`, alice, 'DELETE')).status, 204);
  assert.equal((await api(`documents/${doc.id}/file?version=${updated.version}`, alice)).status, 404);
  assert.equal((await (await api('chat', alice, 'POST', question)).json()).status, 'insufficient');

  const cases: { question: string; page: number; expected: RegExp }[] = [];
  for (const [name, count, page, rows] of [
    ['field-manual', 72, 63, [['Falcon', '12.75', '30'], ['Kestrel', '76.50', '60'], ['Osprey', '93.25', '90']]],
    ['service-schedule', 96, 84, [['Cedar', '82.35', '10'], ['Maple', '103.99', '20'], ['Birch', '178.10', '30']]],
  ] as const) {
    const draw = (cells: readonly string[], y: number) => cells.map((value, i) =>
      `BT /F1 12 Tf ${[72, 260, 410][i]} ${y} Td (${value}) Tj ET`).join('\n');
    const contents = Array.from({ length: count }, (_, i) => i + 1 === page
      ? [draw(['Program', 'Fee USD', 'Duration days'], 700), ...rows.map((cells, j) => draw(cells, 680 - j * 20))].join('\n')
      : `BT /F1 12 Tf 72 700 Td (Section ${i + 1}: Routine documentation and administrative procedures.) Tj ET`);
    const start = performance.now();
    const imported = await api('documents', alice, 'POST', makePdf(contents, name + '.pdf'));
    assert.equal(imported.status, 201, await imported.clone().text());
    t.diagnostic(`${name}, ${count} pages: ${(performance.now() - start).toFixed(1)} ms to index`);
    for (const [program, fee, days] of rows) {
      cases.push({ question: `What is the ${program} fee?`, page, expected: new RegExp(`Program: ${program} \\| Fee USD: ${fee.replace('.', '\\.')} \\|`) });
      cases.push({ question: `What is the ${program} price?`, page, expected: new RegExp(`Program: ${program} \\| Fee USD: ${fee.replace('.', '\\.')} \\|`) });
      cases.push({ question: `What is the ${program} duration?`, page, expected: new RegExp(`Program: ${program} .+Duration days: ${days}$`) });
    }
  }
  const longTimes = [];
  for (const item of cases) {
    const start = performance.now();
    const answer = await (await api('chat', alice, 'POST', { question: item.question })).json();
    longTimes.push(performance.now() - start);
    assert.equal(answer.passages[0]?.page, item.page, item.question);
    assert.match(answer.passages[0]?.quote, item.expected, item.question);
    assert.equal((await (await api('chat', bob, 'POST', { question: item.question })).json()).status, 'insufficient');
  }
  for (const question of ['What is the Bronze price?', 'What is the Falcon refund?', 'How much is the Aspen fee?']) {
    assert.equal((await (await api('chat', alice, 'POST', { question })).json()).status, 'insufficient');
  }
  longTimes.sort((a, b) => a - b);
  t.diagnostic(`Long PDF benchmark: ${cases.length}/${cases.length} correct top citations and 0 cross-account results. Chat p95: ${longTimes[Math.ceil(longTimes.length * .95) - 1].toFixed(1)} ms`);

  if (process.env.NIST_FIXTURE) {
    const form = new FormData();
    form.set('pdf', new Blob([await readFile(process.env.NIST_FIXTURE)], { type: 'application/pdf' }), 'NIST-SP-800-63B-4.pdf');
    const start = performance.now();
    const uploaded = await api('documents', alice, 'POST', form);
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    t.diagnostic(`NIST 129-page PDF indexing: ${(performance.now() - start).toFixed(1)} ms`);
    const queries = [
      ['AAL2 reauthentication', /AAL2:\s*24 hours overall.*1 hour inactivity/i],
      ['AAL3 key exportability', /AAL3:\s*Prohibited/i],
      ['AAL1 replay resistance', /AAL1:\s*Not required/i],
      ['AAL3 phishing resistance', /AAL3:\s*Required/i],
    ] as const;
    const times = [];
    for (const [question, expected] of queries) {
      for (let repetition = 0; repetition < 5; repetition++) {
        const started = performance.now();
        const answer = await (await api('chat', alice, 'POST', { question })).json();
        times.push(performance.now() - started);
        assert.equal(answer.passages[0]?.page, 22, JSON.stringify(answer.passages));
        assert.match(answer.passages[0]?.quote, expected);
      }
      assert.equal((await (await api('chat', bob, 'POST', { question })).json()).status, 'insufficient');
    }
    times.sort((a, b) => a - b);
    t.diagnostic(`NIST benchmark: ${queries.length}/${queries.length} distinct correct top citations; 0 cross-account results; p95 across ${times.length} requests: ${times[Math.ceil(times.length * .95) - 1].toFixed(1)} ms`);
  }

  if (process.env.APOLLO_SCAN_FIXTURE) {
    const form = new FormData();
    form.set('pdf', new Blob([await readFile(process.env.APOLLO_SCAN_FIXTURE)], { type: 'application/pdf' }), 'Apollo-11-scan-excerpt.pdf');
    const start = performance.now();
    const uploaded = await api('documents', alice, 'POST', form);
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const document = await uploaded.json();
    t.diagnostic(`Apollo three-page scan OCR and indexing: ${(performance.now() - start).toFixed(1)} ms`);
    const queries = [
      ['Apollo MSC-00171', 1, /MSC[-–]00171/i],
      ['George Low manager', 2, /George\s+M\.?\s+Low/i],
      ['range zero July', 3, /13:32:00/i],
    ] as const;
    const measurements = [];
    let correct = 0;
    for (const [question, page, expected] of queries) {
      let top;
      for (let repetition = 0; repetition < 7; repetition++) {
        const started = performance.now();
        const response = await api('chat', alice, 'POST', { question, documentId: document.id });
        top = (await response.json()).passages[0];
        measurements.push(performance.now() - started);
      }
      if (top?.page === page && top.ocr === true && expected.test(top.quote)) correct++;
      else t.diagnostic(`OCR citation miss for "${question}": ${JSON.stringify(top)}`);
      assert.equal((await (await api('chat', bob, 'POST', { question })).json()).status, 'insufficient');
    }
    measurements.sort((a, b) => a - b);
    t.diagnostic(`Apollo OCR benchmark: ${correct}/${queries.length} correct top citations; zero cross-account results; HTTP chat p95 ${measurements[Math.ceil(measurements.length * .95) - 1].toFixed(1)} ms`);
    assert.equal(correct, queries.length);
    const degraded = await api('chat', alice, 'POST', { question: 'Apollo accession number', documentId: document.id });
    assert.equal((await degraded.json()).status, 'insufficient', 'Abstain on the degraded accession stamp');
  }
});
