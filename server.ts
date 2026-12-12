import express from 'express';
import multer from 'multer';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Request, Response, NextFunction } from 'express';
import { chunkPageLines } from './retrieval.ts';
import { pageBlocks, taggedBlocks } from './pdf-layout.ts';
import { ocrPageLines, openOcr, renderPageImage } from './pdf-ocr.ts';
import { embedQuery, embedTexts, warmEmbeddings } from './embeddings.ts';
import { UserVectorStore } from './vector-store.ts';
import { MAX_UPLOAD_MB } from './upload-limits.ts';
import {
  generateRagReply,
  getRagCapabilities,
  isSmallTalk,
  loadLocalEnv,
  routeChatIntent,
  streamConversationalReply,
  streamGroundedRagReply,
} from './rag.ts';
import type { ChatTurn, Evidence } from './rag.ts';

loadLocalEnv();

const MAX_PAGES = 2000;
const MAX_SCAN_PAGES = 500;
const MAX_CHARACTERS = 20_000_000;

const derive = promisify(scrypt);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const log = (event: string, fields: Record<string, string | number | boolean>) => {
  if (import.meta.main) console.info(JSON.stringify({ event, ...fields }));
};

type UploadProgress = {
  owner: string;
  phase: 'parsing' | 'ocr' | 'embedding' | 'saving' | 'done' | 'error';
  processedPages: number;
  totalPages: number;
  scanPages: number;
  embeddedChunks: number;
  totalChunks: number;
  expires: number;
};

type ExtractedChunk = { page: number; chunkIndex: number; body: string; ocr: boolean; embedding: Float32Array };

export function createApp(path = process.env.DB_PATH || 'documents.sqlite') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE, salt TEXT, password TEXT);
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, owner TEXT, expiry INTEGER);
  `);
  const userStore = new UserVectorStore(path, db);
  const app = express();
  app.disable('x-powered-by');
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    const origin = req.get('origin');
    if (req.method !== 'GET' && origin && origin !== (process.env.APP_ORIGIN || 'http://localhost:3000')) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 0, parts: 2 } });

  function session(req: Request) {
    return req.headers.cookie?.match(/(?:^|;\s*)vl_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  }
  function authenticate(req: Request, res: Response, next: NextFunction) {
    const token = session(req);
    const user = token && db.prepare('SELECT owner FROM sessions WHERE token=? AND expiry>?').get(digest(token), Date.now());
    if (!user) {
      res.status(401).json({ error: 'Sign in to continue.' });
      return;
    }
    res.locals.owner = String(user.owner);
    next();
  }
  const cookie = { httpOnly: true, sameSite: 'strict' as const, secure: process.env.APP_ORIGIN?.startsWith('https:') ?? false, path: '/' };
  const authAttempts = new Map<string, { count: number; expires: number }>();
  for (const action of ['signup', 'login']) app.post('/api/' + action, async (req, res) => {
    const now = Date.now();
    for (const [ip, window] of authAttempts) if (window.expires <= now) authAttempts.delete(ip);
    const ip = req.ip || 'local';
    const window = authAttempts.get(ip) || { count: 0, expires: now + 60_000 };
    authAttempts.set(ip, window);
    if (++window.count > 12) return res.status(429).json({ error: 'Try again in a minute.' });
    const { email, password } = req.body ?? {};
    const trimmedEmail = typeof email === 'string' ? email.trim() : '';
    if (/[A-Z]/.test(trimmedEmail)) {
      return res.status(400).json({ error: 'Email must be lowercase and cannot contain uppercase letters.' });
    }
    if (!trimmedEmail || trimmedEmail.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(trimmedEmail) ||
        typeof password !== 'string' || password.length < 10 || password.length > 128) {
      return res.status(400).json({ error: 'Enter a valid lowercase email and a password of 10 to 128 characters.' });
    }
    const existing = db.prepare('SELECT id,salt,password FROM users WHERE email=?').get(trimmedEmail);
    const freshSalt = randomBytes(16).toString('hex');
    const salt = action === 'login' && existing ? String(existing.salt) : freshSalt;
    const key = await derive(password, salt, 64) as Buffer;
    let owner: string = randomUUID();
    if (action === 'signup') {
      if (!db.prepare('INSERT OR IGNORE INTO users VALUES (?, ?, ?, ?)').run(owner, trimmedEmail, salt, key.toString('hex')).changes) {
        return res.status(409).json({ error: 'This email is already registered.' });
      }
    } else {
      if (!existing || !timingSafeEqual(key, Buffer.from(String(existing.password), 'hex'))) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }
      owner = String(existing.id);
    }
    const token = randomBytes(32).toString('hex');
    const maxAge = 7 * 24 * 60 * 60 * 1000;
    db.prepare('DELETE FROM sessions WHERE expiry<=?').run(now);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), owner, now + maxAge);
    return res.cookie('vl_session', token, { ...cookie, maxAge }).json({ email: trimmedEmail });
  });
  app.post('/api/logout', (req, res) => {
    const token = session(req);
    if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(digest(token));
    res.clearCookie('vl_session', cookie).sendStatus(204);
  });
  app.get('/api/capabilities', authenticate, (_req, res) => {
    res.json(getRagCapabilities());
  });
  app.get('/api/documents', authenticate, (_req, res) => {
    res.json(userStore.listDocuments(res.locals.owner));
  });
  const missing = (res: Response) => res.status(404).json({ error: 'Document not found.' });
  const uploads = new Map<string, UploadProgress>();
  app.get('/api/uploads/:progressId', authenticate, (req, res) => {
    const now = Date.now();
    for (const [id, item] of uploads) if (item.expires <= now) uploads.delete(id);
    const entry = uploads.get(res.locals.owner + ':' + String(req.params.progressId));
    if (!entry || entry.owner !== res.locals.owner) return res.status(404).json({ error: 'Upload progress not found.' });
    const { owner: _owner, expires: _expires, ...status } = entry;
    return res.json(status);
  });
  let indexing = 0;
  const parseUpload = upload.single('pdf');
  function admitUpload(req: Request, res: Response, next: NextFunction) {
    if (indexing >= 1) return res.status(429).json({ error: 'Indexing is busy. Try again shortly.' });
    indexing++;
    parseUpload(req, res, error => {
      if (error) {
        indexing--;
        next(error);
        return;
      }
      void save(req, res).catch(next).finally(() => { indexing--; });
    });
  }

  async function save(req: Request, res: Response) {
    const owner = res.locals.owner;
    const previous = req.params.id ? userStore.findDocument(owner, String(req.params.id)) : undefined;
    if (req.params.id && !previous) return missing(res);
    const file = req.file;
    if (!file || file.buffer.subarray(0, 1024).indexOf('%PDF-') === -1) {
      return res.status(400).json({ error: 'Choose a PDF file.' });
    }
    const started = Date.now();
    const rawProgressId = typeof req.query.progressId === 'string' ? req.query.progressId : '';
    const progressId = /^[a-zA-Z0-9-]{8,64}$/.test(rawProgressId) ? owner + ':' + rawProgressId : '';
    const setProgress = (update: Partial<UploadProgress>) => {
      if (!progressId) return;
      const current = uploads.get(progressId) ?? {
        owner,
        phase: 'parsing',
        processedPages: 0,
        totalPages: 0,
        scanPages: 0,
        embeddedChunks: 0,
        totalChunks: 0,
        expires: Date.now() + 600_000,
      };
      uploads.set(progressId, { ...current, ...update, expires: Date.now() + 60_000 });
    };
    setProgress({ phase: 'parsing' });
    let chunks: ExtractedChunk[];
    try {
      chunks = await extract(file.buffer, setProgress);
    } catch (error) {
      setProgress({ phase: 'error' });
      log('pdf_index_failed', { kind: error instanceof Error ? error.name : 'Unknown', bytes: file.size, ms: Date.now() - started });
      return res.status(422).json({ error: 'The PDF could not be indexed. Try an unlocked PDF, or retry if indexing is temporarily unavailable.' });
    }
    if (!chunks.length) {
      setProgress({ phase: 'error' });
      return res.status(422).json({ error: 'No readable text was found. Try a clearer scan or a PDF with selectable text.' });
    }
    setProgress({ phase: 'saving' });
    const id = previous ? previous.id : randomUUID();
    const version = randomUUID();
    const name = file.originalname.slice(0, 180);
    try {
      const saved = userStore.saveDocument(owner, {
        id,
        name,
        version,
        expectedPreviousVersion: previous?.version,
        bytes: file.buffer,
        chunks,
      });
      if (saved.conflict) {
        setProgress({ phase: 'error' });
        return res.status(409).json({ error: 'The document changed while this upload was processing. Refresh and try again.' });
      }
    } catch (error) {
      setProgress({ phase: 'error' });
      throw error;
    }
    setProgress({ phase: 'done' });
    log('pdf_indexed', { chunks: chunks.length, bytes: file.size, ms: Date.now() - started });
    return res.status(previous ? 200 : 201).json({ id, name, version });
  }
  app.post('/api/documents', authenticate, admitUpload);
  app.put('/api/documents/:id', authenticate, admitUpload);
  app.get('/api/documents/:id/file', authenticate, (req, res) => {
    const file = userStore.getDocumentFile(res.locals.owner, String(req.params.id), String(req.query.version ?? ''));
    if (!file) return missing(res);
    return res.type('application/pdf').set('Content-Disposition', 'inline; filename="source.pdf"')
      .set('Content-Security-Policy', "sandbox; default-src 'none'").send(Buffer.from(file));
  });
  let rendering = 0;
  app.get('/api/documents/:id/pages/:page', authenticate, async (req, res) => {
    const number = Number(req.params.page);
    const version = String(req.query.version ?? '');
    const owner = res.locals.owner;
    if (!Number.isInteger(number) || number < 1 || number > MAX_PAGES) return missing(res);
    if (!userStore.findDocument(owner, String(req.params.id)) || !version) return missing(res);
    if (rendering >= 2) return res.status(429).json({ error: 'Page preview is busy. Open the original PDF or retry shortly.' });
    const file = userStore.getDocumentFile(owner, String(req.params.id), version);
    if (!file) return missing(res);
    rendering++;
    const task = getDocument({ data: file, useSystemFonts: true });
    try {
      const pdf = await task.promise;
      if (number > pdf.numPages) return missing(res);
      const { image } = await renderPageImage(await pdf.getPage(number), 1250);
      if (userStore.findDocument(owner, String(req.params.id))?.version !== version) return missing(res);
      return res.type('png').send(image);
    } finally {
      try { await task.destroy(); }
      finally { rendering--; }
    }
  });
  app.delete('/api/documents/:id', authenticate, (req, res) => {
    if (!userStore.deleteDocument(res.locals.owner, String(req.params.id))) return missing(res);
    return res.sendStatus(204);
  });
  app.post('/api/chat', authenticate, async (req, res) => {
    const { question, documentId, history } = req.body ?? {};
    if (typeof question !== 'string' || !question.trim() || question.length > 1000 ||
        (documentId !== undefined && typeof documentId !== 'string')) {
      return res.status(400).json({ error: 'Enter a question of up to 1,000 characters.' });
    }
    const owner = res.locals.owner;
    if (documentId && !userStore.findDocument(owner, documentId)) return missing(res);
    const validHistory: ChatTurn[] = Array.isArray(history)
      ? history
          .filter((item): item is ChatTurn =>
            Boolean(item) &&
            (item.role === 'user' || item.role === 'assistant') &&
            typeof item.content === 'string' &&
            item.content.trim().length > 0 &&
            item.content.length <= 2000)
          .slice(-8)
      : [];
    const streamMode = req.query.stream === '1';
    const sendEvent = (event: string, payload: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    if (streamMode) {
      res.status(200);
      res.set('Content-Type', 'text/event-stream; charset=utf-8');
      res.set('Cache-Control', 'no-cache, no-transform');
      res.set('Connection', 'keep-alive');
      res.set('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    }

    const scopeDocs = documentId
      ? [userStore.findDocument(owner, documentId)].filter((doc): doc is NonNullable<typeof doc> => Boolean(doc))
      : userStore.listDocuments(owner);
    const docNames = scopeDocs.map(doc => doc.name);
    const capabilities = getRagCapabilities();
    const trimmedQuestion = question.trim();

    if (streamMode && capabilities.provider === 'gemini' && isSmallTalk(trimmedQuestion)) {
      const reply = await streamConversationalReply(trimmedQuestion, validHistory, text => sendEvent('delta', { text }));
      sendEvent('done', reply);
      return res.end();
    }

    const routed = await routeChatIntent(trimmedQuestion, validHistory, docNames);
    if (!documentId && !routed.needsDocumentSearch && routed.reply) {
      if (streamMode) {
        if (routed.reply.answer) sendEvent('delta', { text: routed.reply.answer });
        sendEvent('done', routed.reply);
        return res.end();
      }
      return res.json(routed.reply);
    }

    const searchQuery = routed.standaloneQuery || trimmedQuestion;
    const empty = { status: 'insufficient' as const, answer: null, model: null, passages: [] as Evidence[] };
    if (!scopeDocs.length && !capabilities.llmConfigured) {
      if (streamMode) {
        sendEvent('done', empty);
        return res.end();
      }
      return res.json(empty);
    }

    if (streamMode) sendEvent('phase', { phase: 'searching' });

    const maxPassages = capabilities.provider === 'gemini' ? 6 : 5;
    const minScore = capabilities.provider === 'gemini' ? 0.22 : 0.6;
    const searchStarted = Date.now();
    const queryVector = scopeDocs.length ? await embedQuery(searchQuery).catch(() => {
      log('query_embedding_unavailable', {});
      return null;
    }) : null;
    const matches = scopeDocs.length
      ? userStore.searchVectors(owner, queryVector, {
          query: searchQuery,
          originalQuery: trimmedQuestion,
          documentId: documentId || undefined,
          limit: maxPassages,
          minScore,
        })
      : [];
    log('document_retrieval', { matches: matches.length, vector: queryVector !== null, ms: Date.now() - searchStarted });

    if (!matches.length && capabilities.provider !== 'gemini') {
      if (streamMode) {
        sendEvent('done', empty);
        return res.end();
      }
      return res.json(empty);
    }

    const reply = streamMode
      ? await streamGroundedRagReply(searchQuery, matches, validHistory, docNames, () => {})
      : await generateRagReply(searchQuery, matches, validHistory, docNames);
    const sourcesToVerify = reply.passages.length ? reply.passages : matches;
    const stillCurrent = sourcesToVerify.every(source => userStore.findDocument(owner, source.id)?.version === source.version);
    if (!stillCurrent) {
      const message = 'Your sources changed during this request. Ask again to search the current versions.';
      if (streamMode) {
        sendEvent('error', { error: message });
        return res.end();
      }
      return res.status(409).json({ error: message });
    }
    if (streamMode) {
      if (reply.answer) sendEvent('delta', { text: reply.answer });
      sendEvent('done', reply);
      return res.end();
    }
    return res.json(reply);
  });
  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    const uploadError = error instanceof multer.MulterError;
    const status = uploadError ? 400 : error instanceof SyntaxError ? 400 : 500;
    if (status === 500) log('request_failed', { kind: error.name });
    if (res.headersSent) {
      if (res.get('Content-Type')?.includes('text/event-stream')) {
        res.end('event: error\ndata: {"error":"The request could not be completed."}\n\n');
      } else if (!res.writableEnded) res.destroy();
      return;
    }
    res.status(status).json({ error: uploadError ? `Upload one PDF, up to ${MAX_UPLOAD_MB} MB.` : status === 400 ? 'Invalid request.' : 'The request could not be completed.' });
  });
  return {
    app,
    userStore,
    close: () => {
      userStore.close();
      db.close();
    },
  };
}

export async function extract(
  bytes: Buffer,
  onProgress?: (update: Partial<UploadProgress>) => void,
): Promise<ExtractedChunk[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  // One OCR worker keeps simultaneous raster decoding bounded on small hosts.
  const workers: (Awaited<ReturnType<typeof openOcr>> | undefined)[] = [undefined];
  const workerTasks: Promise<void>[] = [Promise.resolve()];
  let ocrError: unknown;
  try {
    const pdf = await task.promise;
    if (pdf.numPages > MAX_PAGES) throw new Error('Page limit');
    onProgress?.({ phase: 'parsing', totalPages: pdf.numPages, processedPages: 0, scanPages: 0 });
    const pageLines: { lines: { text: string; table: boolean }[]; ocr: boolean }[] = Array.from(
      { length: pdf.numPages },
      () => ({ lines: [], ocr: false }),
    );
    let characters = 0;
    let scanPages = 0;
    for (let page = 1; page <= pdf.numPages; page++) {
      const source = await pdf.getPage(page);
      const content = await source.getTextContent({ includeMarkedContent: true });
      const native = content.items.filter(item => 'str' in item);
      const ocr = !native.some(item => /[\p{L}\p{N}]/u.test(item.str));
      if (ocr) {
        if (++scanPages > MAX_SCAN_PAGES) throw new Error('OCR page limit');
        onProgress?.({ phase: 'ocr', processedPages: page, totalPages: pdf.numPages, scanPages });
        const slot = 0;
        await workerTasks[slot];
        if (ocrError) throw ocrError;
        const rendered = await renderPageImage(source, 2350);
        source.cleanup();
        workers[slot] ??= await openOcr();
        const worker = workers[slot]!;
        workerTasks[slot] = workerTasks[slot].then(async () => {
          const lines = await ocrPageLines(rendered, worker, pageBlocks);
          characters += lines.reduce((sum, item) => sum + item.text.length, 0);
          if (characters > MAX_CHARACTERS) throw new Error('Text limit');
          pageLines[page - 1] = { lines, ocr: true };
        }).catch(error => { ocrError ??= error; });
      } else {
        characters += native.reduce((sum, item) => sum + item.str.length, 0);
        if (characters > MAX_CHARACTERS) throw new Error('Text limit');
        const { blocks, remaining } = taggedBlocks(await source.getStructTree(), content.items);
        pageLines[page - 1] = { lines: [...blocks, ...pageBlocks(remaining)], ocr: false };
        source.cleanup();
        onProgress?.({ phase: 'parsing', processedPages: page, totalPages: pdf.numPages, scanPages });
      }
    }
    await Promise.all(workerTasks);
    if (ocrError) throw ocrError;
    // Release OCR memory before loading/running the embedding model.
    await Promise.all(workers.map(worker => worker?.terminate()));
    workers.fill(undefined);

    const rawChunks: { page: number; chunkIndex: number; body: string; ocr: boolean }[] = [];
    for (let i = 0; i < pageLines.length; i++) {
      const { lines, ocr } = pageLines[i];
      const bodies = chunkPageLines(lines);
      bodies.forEach((body, chunkIndex) => {
        rawChunks.push({ page: i + 1, chunkIndex, body, ocr });
      });
    }
    if (!rawChunks.length) return [];
    onProgress?.({ phase: 'embedding', embeddedChunks: 0, totalChunks: rawChunks.length });
    const vectors = await embedTexts(
      rawChunks.map(chunk => chunk.body),
      (done, total) => onProgress?.({ phase: 'embedding', embeddedChunks: done, totalChunks: total }),
    );
    return rawChunks.map((chunk, i) => ({ ...chunk, embedding: vectors[i] }));
  } finally {
    try { await task.destroy(); }
    finally { await Promise.allSettled(workers.map(worker => worker?.terminate())); }
  }
}

if (import.meta.main) {
  warmEmbeddings();
  const httpServer = createApp().app.listen(Number(process.env.API_PORT || 3001), '127.0.0.1');
  httpServer.requestTimeout = 1_800_000;
}
