import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import { createApp } from '../server.ts';
import { taggedBlocks } from '../pdf-layout.ts';
import { openOcr, recognizePageImage } from '../pdf-ocr.ts';
import { chunkPageLines } from '../retrieval.ts';
import { validateAnswerSources } from '../rag.ts';

test('renumbers inline citations to match the returned source list', () => {
  const source = (page: number) => ({ id: 'doc', name: 'report.pdf', version: 'v1', ocr: false, page, quote: 'Award details' });
  const passages = [source(1), source(2), source(3)];
  assert.deepEqual(validateAnswerSources('The award is listed [2].', passages), {
    answer: 'The award is listed [1].', passages: [passages[1]],
  });
  assert.deepEqual(validateAnswerSources('Details [3], [1], and [3].', passages), {
    answer: 'Details [1], [2], and [1].', passages: [passages[2], passages[0]],
  });
});

test('chunkPageLines preserves table rows and overlaps adjacent prose chunks', () => {
  const lines = [
    { text: 'Policy section one covers domestic travel approvals and manager sign-off requirements.', table: false },
    { text: 'Receipts must be submitted within fourteen calendar days of returning from the trip.', table: false },
    { text: 'Program: Falcon | Fee USD: 125 | Duration days: 30', table: true },
  ];
  const chunks = chunkPageLines(lines, 95, 30);
  assert.equal(chunks.length, 3);
  assert.match(chunks[0], /Policy section one/);
  assert.match(chunks[1], /approvals|requirements/);
  assert.match(chunks[1], /Receipts must be submitted/);
  assert.equal(chunks[2], 'Program: Falcon | Fee USD: 125 | Duration days: 30');
});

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
  const savedGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const { app, close } = createApp(':memory:');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    close();
    if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGeminiKey;
  });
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
  const uppercaseSignup = await api('signup', '', 'POST', { email: 'Alice@example.org', password: 'test-password-123' });
  assert.equal(uppercaseSignup.status, 400);
  const uppercaseLogin = await api('login', '', 'POST', { email: 'Alice@example.org', password: 'test-password-123' });
  assert.equal(uppercaseLogin.status, 400);
  for (const invalid of ['a@.b', 'a@b..c', 'a@b.c.']) {
    const res = await api('signup', '', 'POST', { email: invalid, password: 'test-password-123' });
    assert.equal(res.status, 400, `Expected ${invalid} to be rejected`);
  }
  const alice = await signup('alice');
  const trimmedLogin = await api('login', '', 'POST', { email: ' alice@example.org ', password: 'test-password-123' });
  assert.equal(trimmedLogin.status, 200);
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
  const semantic = await (await api('chat', alice, 'POST', { question: 'How much money do staff get daily on trips?' })).json();
  assert.match(semantic.passages[0]?.quote ?? '', /125 per day/);
  assert.equal(semantic.passages[0]?.page, 2);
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

  const largePdf = makePdf(['BT /F1 12 Tf 72 700 Td (Large archive policy verified.) Tj ET' + ' '.repeat(16 * 1024 * 1024)], 'large.pdf');
  const largeUpload = await api('documents', alice, 'POST', largePdf);
  assert.equal(largeUpload.status, 201, await largeUpload.clone().text());
  const largeDoc = await largeUpload.json();
  assert.equal((await api(`documents/${largeDoc.id}`, alice, 'DELETE')).status, 204);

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

  // Verify capabilities, upload progress tracking, and mocked Gemini conversational RAG
  const caps = await (await api('capabilities', alice)).json();
  assert.equal(caps.embeddingModel, 'Xenova/all-MiniLM-L6-v2');
  const progressUpload = await api('documents?progressId=test-progress-1234', alice, 'POST', pdf('210'));
  assert.equal(progressUpload.status, 201);
  const progressDoc = await progressUpload.json();
  const aliceProgress = await api('uploads/test-progress-1234', alice);
  assert.equal(aliceProgress.status, 200);
  assert.equal((await aliceProgress.json()).phase, 'done');
  assert.equal((await api('uploads/test-progress-1234', bob)).status, 404);

  process.env.GEMINI_API_KEY = 'test-gemini-key';
  const realFetchForGemini = globalThis.fetch;
  let geminiPayload = { found: true, isGreeting: false, answer: 'The daily travel allowance is **$210 per day** [1].', citedIndices: [1] };
  let routerCalls = 0;
  const geminiMock = t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (url.includes(':streamGenerateContent')) {
        const chunkText = bodyStr.includes('Do not mention or search uploaded PDFs')
          ? 'Hi there! How can I help?'
          : 'The allowance is **$210 per day** [1].';
        const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: chunkText.slice(0, 12) }] } }] })}\n\n` +
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: chunkText.slice(12) }] } }] })}\n\n`;
        return Promise.resolve(new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
      }
      if (bodyStr.includes('needsDocumentSearch')) {
        routerCalls++;
        if (bodyStr.includes('Latest message: Tell me a joke')) {
          return Promise.resolve(Response.json({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ needsDocumentSearch: false, standaloneQuery: '', conversationalReply: 'Why did the PDF cross the road? To get indexed!' }) }] } }],
          }));
        }
        return Promise.resolve(Response.json({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ needsDocumentSearch: true, standaloneQuery: 'What is the travel allowance?' }) }] } }],
        }));
      }
      if (bodyStr.includes('Do not mention or search uploaded PDFs')) {
        return Promise.resolve(Response.json({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ answer: 'Hi! How can I help you today?' }) }] } }],
        }));
      }
      return Promise.resolve(Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify(geminiPayload) }] } }],
      }));
    }
    return realFetchForGemini(input, init);
  });
  try {
    const greeting = await (await api('chat', alice, 'POST', { question: 'hi' })).json();
    assert.equal(greeting.status, 'chat');
    assert.equal(greeting.answer, 'Hi! How can I help you today?');
    assert.deepEqual(greeting.passages, []);
    assert.equal(routerCalls, 0);

    const offTopic = await (await api('chat', alice, 'POST', { question: 'Tell me a joke' })).json();
    assert.equal(offTopic.status, 'chat');
    assert.match(offTopic.answer, /indexed/);
    assert.deepEqual(offTopic.passages, []);
    assert.equal(routerCalls, 1);

    const ragAnswer = await (await api('chat', alice, 'POST', {
      question: 'What is it for trips?',
      documentId: progressDoc.id,
      history: [{ role: 'user', content: 'Checking the new handbook' }],
    })).json();
    assert.equal(ragAnswer.status, 'answer');
    assert.match(ragAnswer.answer, /\$210 per day/);
    assert.equal(ragAnswer.passages.length, 1);
    assert.equal(ragAnswer.passages[0].page, 2);

    for (const answer of ['The amount is $210 per day.', 'The amount is $210 [99].', 'The amount is $999 [1].']) {
      geminiPayload = { ...geminiPayload, answer };
      const rejected = await (await api('chat', alice, 'POST', {
        question: 'What is the travel allowance?', documentId: progressDoc.id,
      })).json();
      assert.equal(rejected.status, 'insufficient');
      assert.deepEqual(rejected.passages, []);
    }

    const streamRes = await api('chat?stream=1', alice, 'POST', { question: 'hi' });
    assert.equal(streamRes.status, 200);
    const streamText = await streamRes.text();
    assert.match(streamText, /event: delta/);
    assert.match(streamText, /Hi there! How can I help\?/);
    assert.match(streamText, /event: done/);
  } finally {
    geminiMock.mock.restore();
    delete process.env.GEMINI_API_KEY;
  }
});

test('recognizePageImage extracts white text inside a colored card', async () => {
  const width = 1200;
  const height = 700;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fffef6';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#0a0a0a';
  ctx.font = '24px sans-serif';
  ctx.fillText('The following values make up our core palette.', 80, 90);
  ctx.fillStyle = '#258926';
  ctx.fillRect(100, 180, 560, 320);
  ctx.fillStyle = '#ffffff';
  ctx.font = '28px sans-serif';
  ctx.fillText('Barique Green', 140, 240);
  ctx.font = '22px sans-serif';
  ctx.fillText('HEX: #258926', 140, 420);

  const worker = await openOcr();
  try {
    const fragments = await recognizePageImage(
      { image: canvas.toBuffer('image/png'), scale: 1, height },
      worker,
    );
    const text = fragments.map(item => item.str).join(' ');
    assert.match(text, /Barique/i);
    assert.match(text, /#258926/);
  } finally {
    await worker.terminate();
  }
});

test('stores documents and vector embeddings in separate per-user databases', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'virallens-per-user-'));
  const authPath = join(dir, 'auth.sqlite');
  const { app, close, userStore } = createApp(authPath);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    close();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const api = (route: string, cookie = '', method = 'GET', body?: FormData | object) => fetch(
    `http://127.0.0.1:${address.port}/api/${route}`,
    {
      method,
      headers: { cookie, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    },
  );
  const signup = async (email: string) => {
    const res = await api('signup', '', 'POST', { email, password: 'test-password-123' });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie')!.split(';')[0];
  };
  const alice = await signup('alice@example.org');
  const bob = await signup('bob@example.org');
  const uploadRes = await api('documents', alice, 'POST', pdf('155'));
  assert.equal(uploadRes.status, 201);

  const authDb = new DatabaseSync(authPath);
  const users = authDb.prepare('SELECT id, email FROM users').all() as { id: string; email: string }[];
  const tables = authDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
  authDb.close();
  assert.deepEqual(tables.map(row => row.name).sort(), ['sessions', 'users']);

  const aliceId = users.find(u => u.email === 'alice@example.org')!.id;
  const bobId = users.find(u => u.email === 'bob@example.org')!.id;
  const aliceDbPath = userStore.userDbFilePath(aliceId)!;
  const bobDbPath = userStore.userDbFilePath(bobId)!;
  assert.equal(existsSync(aliceDbPath), true);
  assert.equal(existsSync(bobDbPath), false);

  const aliceAnswer = await (await api('chat', alice, 'POST', { question: 'What is the travel allowance?' })).json();
  assert.match(aliceAnswer.passages[0]?.quote ?? '', /155 per day/);
  const bobAnswer = await (await api('chat', bob, 'POST', { question: 'What is the travel allowance?' })).json();
  assert.equal(bobAnswer.status, 'insufficient');
  assert.equal(existsSync(bobDbPath), false);
  const query = { query: 'What is the travel allowance?', minScore: 0.6, limit: 1 };
  assert.match(userStore.searchVectors(aliceId, null, query)[0]?.quote ?? '', /155 per day/);
  assert.deepEqual(userStore.searchVectors(bobId, null, query), []);

  const resume = makePdf([
    'BT /F1 12 Tf 72 700 Td (Android Development Intern) Tj ET\n' +
    'BT /F1 12 Tf 350 700 Td (Jun 2024 - Aug 2024) Tj ET\n' +
    'BT /F1 12 Tf 72 680 Td (Netleon Technologies Pvt. Ltd.) Tj ET',
  ], 'synthetic-resume.pdf');
  const uploadedResume = await api('documents', alice, 'POST', resume);
  assert.equal(uploadedResume.status, 201);
  const hit = userStore.searchVectors(aliceId, null, {
    ...query, originalQuery: 'when did I intern at netleon technologies', query: 'What was the academic award?',
  })[0];
  assert.equal(hit?.page, 1);
  assert.match(hit?.quote ?? '', /Android Development Intern — Netleon Technologies Pvt\. Ltd\. — Jun 2024 - Aug 2024/);
});

test('persists user database across reopening and purges deleted PDF data from RAG', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'virallens-persist-'));
  const authPath = join(dir, 'auth.sqlite');
  const { app, close, userStore } = createApp(authPath);
  let closed = false;
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    if (!closed) close();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const api = (route: string, cookie = '', method = 'GET', body?: FormData | object) => fetch(
    `http://127.0.0.1:${address.port}/api/${route}`,
    {
      method,
      headers: { cookie, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    },
  );
  const creds = { email: 'persist@example.org', password: 'test-password-123' };
  const signup = await api('signup', '', 'POST', creds);
  assert.equal(signup.status, 200);
  const cookie1 = signup.headers.get('set-cookie')!.split(';')[0];

  const makeNote = (text: string, name: string) => makePdf([`BT /F1 12 Tf 72 700 Td (${text}) Tj ET`], name);
  const upA = await api('documents', cookie1, 'POST', makeNote('Project Alpha launch code is 9911.', 'alpha.pdf'));
  const upB = await api('documents', cookie1, 'POST', makeNote('Project Beta budget is 4422 USD.', 'beta.pdf'));
  assert.equal(upA.status, 201);
  assert.equal(upB.status, 201);
  const docA = await upA.json();
  const docB = await upB.json();

  await api('logout', cookie1, 'POST');
  assert.equal((await api('documents', cookie1)).status, 401);

  const login = await api('login', '', 'POST', creds);
  assert.equal(login.status, 200);
  const cookie2 = login.headers.get('set-cookie')!.split(';')[0];
  const list = await (await api('documents', cookie2)).json();
  assert.equal(list.length, 2);

  const alphaBefore = await (await api('chat', cookie2, 'POST', { question: 'What is the Project Alpha launch code?' })).json();
  assert.match(alphaBefore.passages[0]?.quote ?? '', /9911/);

  assert.equal((await api(`documents/${docA.id}`, cookie2, 'DELETE')).status, 204);
  const listAfter = await (await api('documents', cookie2)).json();
  assert.deepEqual(listAfter.map((d: { id: string }) => d.id), [docB.id]);

  const alphaAfter = await (await api('chat', cookie2, 'POST', { question: 'What is the Project Alpha launch code?' })).json();
  assert.equal(alphaAfter.status, 'insufficient');
  assert.deepEqual(alphaAfter.passages, []);

  const betaAfter = await (await api('chat', cookie2, 'POST', { question: 'What is the Project Beta budget?' })).json();
  assert.match(betaAfter.passages[0]?.quote ?? '', /4422/);

  const authDb = new DatabaseSync(authPath);
  const userRow = authDb.prepare('SELECT id FROM users WHERE email=?').get(creds.email) as { id: string };
  authDb.close();
  const userDb = new DatabaseSync(userStore.userDbFilePath(userRow.id)!);
  const remainingDocs = userDb.prepare('SELECT doc FROM vector_chunks').all() as { doc: string }[];
  userDb.close();
  assert(remainingDocs.length > 0);
  assert(remainingDocs.every(row => row.doc === docB.id));

  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  close();
  closed = true;
  const reopened = createApp(authPath);
  try {
    assert.deepEqual(reopened.userStore.listDocuments(userRow.id).map(d => d.id), [docB.id]);
    assert.match(reopened.userStore.searchVectors(userRow.id, null, {
      query: 'Project Beta budget', documentId: docB.id, limit: 1, minScore: 0.6,
    })[0]?.quote ?? '', /4422/);
  } finally {
    reopened.close();
  }
});
