import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EMBEDDING_DIMS, packEmbedding, unpackEmbedding } from './embeddings.ts';
import type { Evidence } from './rag.ts';
import { searchTerms } from './retrieval.ts';

export type StoredVectorChunk = {
  page: number;
  chunkIndex: number;
  body: string;
  ocr: boolean;
  embedding: Float32Array;
};

export type DocumentSummary = {
  id: string;
  name: string;
  version: string;
};

type ChunkMeta = {
  id: string;
  name: string;
  version: string;
  page: number;
  ocr: boolean;
  quote: string;
};

type UserVectorIndex = {
  vectors: Float32Array;
  chunks: ChunkMeta[];
  terms: Set<string>[];
};

/**
 * Manages isolated per-user SQLite vector databases and an in-memory typed-array
 * vector cache for fast cosine-similarity retrieval.
 */
export class UserVectorStore {
  private readonly inMemory: boolean;
  private readonly userDbDir: string | null;
  private readonly authDb: DatabaseSync;
  private readonly dbs = new Map<string, DatabaseSync>();
  private readonly indexCache = new Map<string, UserVectorIndex>();
  private readonly migratedOwners = new Set<string>();

  constructor(authDbPath: string, authDb: DatabaseSync) {
    this.inMemory = authDbPath === ':memory:';
    this.userDbDir = this.inMemory ? null : join(dirname(resolve(authDbPath)), 'user_dbs');
    this.authDb = authDb;
  }

  private getUserDb(owner: string): DatabaseSync {
    if (!/^[a-f0-9-]{8,64}$/i.test(owner)) {
      throw new Error('Invalid owner identifier.');
    }
    let db = this.dbs.get(owner);
    if (!db) {
      if (this.inMemory) {
        db = new DatabaseSync(':memory:');
      } else {
        mkdirSync(this.userDbDir!, { recursive: true });
        db = new DatabaseSync(join(this.userDbDir!, `${owner}.sqlite`));
      }
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS documents(
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          version TEXT NOT NULL,
          file BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS vector_chunks(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          doc TEXT NOT NULL,
          page INTEGER NOT NULL,
          chunk_index INTEGER NOT NULL,
          ocr INTEGER NOT NULL DEFAULT 0,
          body TEXT NOT NULL,
          embedding BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS vector_chunks_doc ON vector_chunks(doc);
        CREATE TABLE IF NOT EXISTS ocr_pages(
          doc TEXT NOT NULL,
          page INTEGER NOT NULL,
          PRIMARY KEY(doc, page)
        ) WITHOUT ROWID;
      `);
      this.dbs.set(owner, db);
    }
    if (!this.migratedOwners.has(owner)) {
      this.migratedOwners.add(owner);
      this.migrateLegacyOwnerData(owner, db);
    }
    return db;
  }

  private migrateLegacyOwnerData(owner: string, userDb: DatabaseSync) {
    const hasDocsTable = this.authDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='documents'")
      .get();
    if (!hasDocsTable) return;
    const legacyDocs = this.authDb
      .prepare('SELECT id, name, version, file FROM documents WHERE owner=?')
      .all(owner) as { id: string; name: string; version: string; file: Uint8Array }[];
    if (!legacyDocs.length) return;

    const hasChunksTable = Boolean(
      this.authDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chunks'").get(),
    );
    const hasOcrTable = Boolean(
      this.authDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ocr_pages'").get(),
    );
    const hasPassagesTable = Boolean(
      this.authDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='passages'").get(),
    );

    userDb.exec('BEGIN');
    try {
      const insertDoc = userDb.prepare('INSERT OR IGNORE INTO documents VALUES (?, ?, ?, ?)');
      const insertChunk = userDb.prepare(
        'INSERT INTO vector_chunks(doc, page, chunk_index, ocr, body, embedding) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertOcr = userDb.prepare('INSERT OR IGNORE INTO ocr_pages VALUES (?, ?)');
      const selectChunks = hasChunksTable
        ? this.authDb.prepare('SELECT page, chunk_index, ocr, body, embedding FROM chunks WHERE doc=?')
        : null;
      const selectOcr = hasOcrTable
        ? this.authDb.prepare('SELECT page FROM ocr_pages WHERE doc=?')
        : null;

      for (const doc of legacyDocs) {
        const inserted = insertDoc.run(doc.id, doc.name, doc.version, doc.file).changes;
        if (!inserted) continue;
        if (selectChunks) {
          const rows = selectChunks.all(doc.id) as {
            page: number;
            chunk_index: number;
            ocr: number;
            body: string;
            embedding: Uint8Array;
          }[];
          for (const row of rows) {
            insertChunk.run(doc.id, row.page, row.chunk_index, row.ocr, row.body, row.embedding);
          }
        }
        if (selectOcr) {
          const ocrRows = selectOcr.all(doc.id) as { page: number }[];
          for (const row of ocrRows) insertOcr.run(doc.id, row.page);
        }
      }
      userDb.exec('COMMIT');
    } catch (error) {
      userDb.exec('ROLLBACK');
      throw error;
    }

    this.authDb.exec('BEGIN');
    try {
      for (const doc of legacyDocs) {
        if (hasPassagesTable) this.authDb.prepare('DELETE FROM passages WHERE doc=?').run(doc.id);
        if (hasChunksTable) this.authDb.prepare('DELETE FROM chunks WHERE doc=?').run(doc.id);
        if (hasOcrTable) this.authDb.prepare('DELETE FROM ocr_pages WHERE doc=?').run(doc.id);
      }
      this.authDb.prepare('DELETE FROM documents WHERE owner=?').run(owner);
      this.authDb.exec('COMMIT');
    } catch (error) {
      this.authDb.exec('ROLLBACK');
      throw error;
    }
    this.indexCache.delete(owner);
  }

  private hasLegacyOwnerData(owner: string): boolean {
    if (this.migratedOwners.has(owner)) return false;
    const hasDocsTable = this.authDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='documents'")
      .get();
    if (!hasDocsTable) return false;
    return Boolean(this.authDb.prepare('SELECT 1 FROM documents WHERE owner=? LIMIT 1').get(owner));
  }

  private getExistingUserDb(owner: string): DatabaseSync | null {
    if (!/^[a-f0-9-]{8,64}$/i.test(owner)) {
      throw new Error('Invalid owner identifier.');
    }
    const open = this.dbs.get(owner);
    if (open) return open;
    if (this.hasLegacyOwnerData(owner)) return this.getUserDb(owner);
    if (this.inMemory) return null;
    const filePath = this.userDbFilePath(owner);
    if (!filePath || !existsSync(filePath)) return null;
    return this.getUserDb(owner);
  }

  listDocuments(owner: string): DocumentSummary[] {
    const db = this.getExistingUserDb(owner);
    if (!db) return [];
    return db
      .prepare('SELECT id, name, version FROM documents ORDER BY rowid DESC')
      .all() as DocumentSummary[];
  }

  findDocument(owner: string, id: string): DocumentSummary | undefined {
    const db = this.getExistingUserDb(owner);
    if (!db) return undefined;
    return db
      .prepare('SELECT id, name, version FROM documents WHERE id=?')
      .get(id) as DocumentSummary | undefined;
  }

  getDocumentFile(owner: string, id: string, version: string): Uint8Array | null {
    const db = this.getExistingUserDb(owner);
    if (!db) return null;
    const row = db
      .prepare('SELECT file FROM documents WHERE id=? AND version=?')
      .get(id, version) as { file: Uint8Array } | undefined;
    return row?.file ?? null;
  }

  saveDocument(
    owner: string,
    params: {
      id: string;
      name: string;
      version: string;
      expectedPreviousVersion?: string;
      bytes: Buffer;
      chunks: StoredVectorChunk[];
    },
  ): { conflict: boolean } {
    const db = this.getUserDb(owner);
    db.exec('BEGIN');
    try {
      if (params.expectedPreviousVersion !== undefined) {
        const result = db
          .prepare('UPDATE documents SET name=?, version=?, file=? WHERE id=? AND version=?')
          .run(params.name, params.version, params.bytes, params.id, params.expectedPreviousVersion);
        if (!result.changes) {
          db.exec('ROLLBACK');
          return { conflict: true };
        }
        db.prepare('DELETE FROM vector_chunks WHERE doc=?').run(params.id);
        db.prepare('DELETE FROM ocr_pages WHERE doc=?').run(params.id);
      } else {
        db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?)').run(
          params.id,
          params.name,
          params.version,
          params.bytes,
        );
      }
      const insertChunk = db.prepare(
        'INSERT INTO vector_chunks(doc, page, chunk_index, ocr, body, embedding) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const chunk of params.chunks) {
        insertChunk.run(
          params.id,
          chunk.page,
          chunk.chunkIndex,
          chunk.ocr ? 1 : 0,
          chunk.body,
          packEmbedding(chunk.embedding),
        );
      }
      const markOcr = db.prepare('INSERT INTO ocr_pages VALUES (?, ?)');
      for (const page of new Set(params.chunks.filter(item => item.ocr).map(item => item.page))) {
        markOcr.run(params.id, page);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    this.indexCache.delete(owner);
    return { conflict: false };
  }

  deleteDocument(owner: string, id: string): boolean {
    const db = this.getExistingUserDb(owner);
    if (!db || !this.findDocument(owner, id)) return false;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM vector_chunks WHERE doc=?').run(id);
      db.prepare('DELETE FROM ocr_pages WHERE doc=?').run(id);
      db.prepare('DELETE FROM documents WHERE id=?').run(id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.indexCache.delete(owner);
    return true;
  }

  private getUserIndex(owner: string): UserVectorIndex {
    const cached = this.indexCache.get(owner);
    if (cached) return cached;
    const db = this.getExistingUserDb(owner);
    if (!db) return { vectors: new Float32Array(0), chunks: [], terms: [] };
    const rows = db
      .prepare(
        `SELECT c.doc AS id, c.page, c.ocr, c.body AS quote, c.embedding, d.name, d.version
         FROM vector_chunks c JOIN documents d ON d.id=c.doc`,
      )
      .all() as {
      id: string;
      page: number;
      ocr: number;
      quote: string;
      embedding: Uint8Array;
      name: string;
      version: string;
    }[];
    const vectors = new Float32Array(rows.length * EMBEDDING_DIMS);
    const chunks: ChunkMeta[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      vectors.set(unpackEmbedding(row.embedding), i * EMBEDDING_DIMS);
      chunks[i] = {
        id: row.id,
        name: row.name,
        version: row.version,
        page: row.page,
        ocr: Boolean(row.ocr),
        quote: row.quote,
      };
    }
    const index = { vectors, chunks, terms: chunks.map(chunk => new Set(searchTerms(chunk.quote, Infinity))) };
    this.indexCache.set(owner, index);
    return index;
  }

  searchVectors(
    owner: string,
    queryVec: Float32Array | null,
    options: { documentId?: string; limit: number; minScore: number; query?: string; originalQuery?: string },
  ): (Evidence & { score: number })[] {
    const { vectors, chunks, terms } = this.getUserIndex(owner);
    const queries = [options.originalQuery, options.query].filter((query): query is string => Boolean(query)).map(query => searchTerms(query));
    const keywords = new Set(queries.flat());
    const frequency = new Map([...keywords].map(term => [term, 0]));
    for (const [i, chunk] of chunks.entries()) {
      if (options.documentId && chunk.id !== options.documentId) continue;
      for (const term of keywords) if (terms[i].has(term)) frequency.set(term, frequency.get(term)! + 1);
    }
    const weights = new Map([...keywords].map(term => [term, Math.log(1 + chunks.length / (1 + frequency.get(term)!))]));
    const weightedQueries = queries.map(terms => ({ terms, total: terms.reduce((sum, term) => sum + weights.get(term)!, 0) }));
    const matches: (Evidence & { score: number; rank: number })[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const meta = chunks[i];
      if (options.documentId && meta.id !== options.documentId) continue;
      const offset = i * EMBEDDING_DIMS;
      let score = 0;
      if (queryVec) for (let d = 0; d < EMBEDDING_DIMS; d++) {
        score += vectors[offset + d] * queryVec[d];
      }
      const lexical = Math.max(0, ...weightedQueries.map(query => query.total
        ? query.terms.reduce((sum, term) => sum + (terms[i].has(term) ? weights.get(term)! : 0), 0) / query.total : 0));
      if ((queryVec && score >= options.minScore) || lexical >= 0.72) {
        matches.push({ ...meta, score: Math.max(score, lexical), rank: 0.6 * Math.max(score, 0) + 0.4 * lexical });
      }
    }
    return matches.sort((a, b) => b.rank - a.rank).slice(0, options.limit).map(({ rank: _rank, ...source }) => source);
  }

  userDbFilePath(owner: string): string | null {
    if (this.inMemory || !this.userDbDir) return null;
    return join(this.userDbDir, `${owner}.sqlite`);
  }

  close() {
    this.indexCache.clear();
    for (const db of this.dbs.values()) {
      db.close();
    }
    this.dbs.clear();
  }
}
