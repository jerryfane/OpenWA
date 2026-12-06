import { DataSource, QueryRunner } from 'typeorm';

export interface MessageAltValues {
  chatIdAlt: string | null;
  authorAlt: string | null;
}

export interface MessageAltBackfillResult {
  scanned: number;
  updated: number;
  skipped: number;
}

function readAltString(bag: Record<string, unknown>, key: 'chatIdAlt' | 'authorAlt'): string | null {
  const value = bag[key];
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null;
  return value;
}

/**
 * Extracts `chatIdAlt` / `authorAlt` from a message row's `metadata` using the same `JSON.parse`
 * (`simple-json`) semantics as the application. Accepts either serialized JSON text or an already
 * parsed object (e.g. from backup restore). Unparseable, non-object, empty, or NUL-containing values
 * resolve to `null` and never throw.
 */
export function extractMessageAltFromMetadata(metadata: unknown): MessageAltValues {
  let parsed: unknown = metadata;
  if (typeof metadata === 'string') {
    try {
      parsed = JSON.parse(metadata);
    } catch {
      return { chatIdAlt: null, authorAlt: null };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { chatIdAlt: null, authorAlt: null };
  }
  const bag = parsed as Record<string, unknown>;
  return {
    chatIdAlt: readAltString(bag, 'chatIdAlt'),
    authorAlt: readAltString(bag, 'authorAlt'),
  };
}

interface PendingAltUpdate {
  id: string;
  chatIdAlt: string | null;
  authorAlt: string | null;
}

const UPDATE_CHUNK_SIZE = 100;

async function applyAltUpdateChunk(
  executor: QueryRunner | DataSource,
  isPostgres: boolean,
  chunk: PendingAltUpdate[],
): Promise<void> {
  if (chunk.length === 0) return;

  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return isPostgres ? `$${params.length}` : '?';
  };

  const setClauses: string[] = [];

  const chatRows = chunk.filter(row => row.chatIdAlt !== null);
  if (chatRows.length > 0) {
    const cases = chatRows.map(row => `WHEN ${bind(row.id)} THEN ${bind(row.chatIdAlt)}`).join(' ');
    setClauses.push(`"chatIdAlt" = COALESCE("chatIdAlt", CASE "id" ${cases} END)`);
  }

  const authorRows = chunk.filter(row => row.authorAlt !== null);
  if (authorRows.length > 0) {
    const cases = authorRows.map(row => `WHEN ${bind(row.id)} THEN ${bind(row.authorAlt)}`).join(' ');
    setClauses.push(`"authorAlt" = COALESCE("authorAlt", CASE "id" ${cases} END)`);
  }

  if (setClauses.length === 0) return;

  const idPlaceholders = chunk.map(row => bind(row.id)).join(', ');
  await executor.query(`UPDATE "messages" SET ${setClauses.join(', ')} WHERE "id" IN (${idPlaceholders})`, params);
}

/**
 * Idempotently backfills `messages.chatIdAlt` and `messages.authorAlt` from `messages.metadata` in
 * TypeScript (same code path for SQLite and PostgreSQL).
 *
 * Keyset-paginates over `id`, parses `metadata` with `JSON.parse` (matching `simple-json` semantics
 * so valid metadata containing escaped NULs such as `\u0000` in a quote body never trips Postgres's
 * `jsonb` 22P05 error), takes only non-empty NUL-free strings, and batch-updates NULL columns
 * without ever overwriting existing non-null values. Unparseable rows are skipped, never aborting.
 *
 * Lives outside `src/database/migrations/` because TypeORM's migration glob loader instantiates
 * every exported function in `migrations/` as a constructor.
 */
export async function backfillMessageAltColumns(
  executor: QueryRunner | DataSource,
  batchSize = 500,
): Promise<MessageAltBackfillResult> {
  const dbType = 'dataSource' in executor ? executor.dataSource.options.type : executor.options.type;
  const isPostgres = dbType === 'postgres';
  const safeBatchSize = Math.max(1, Math.trunc(batchSize));

  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let lastId: string | null = null;

  for (;;) {
    const params: unknown[] = [];
    const whereParts = [
      `"metadata" IS NOT NULL`,
      `("chatIdAlt" IS NULL OR "authorAlt" IS NULL)`,
      `("metadata" LIKE '%"chatIdAlt"%' OR "metadata" LIKE '%"authorAlt"%')`,
    ];
    if (lastId !== null) {
      params.push(lastId);
      whereParts.push(`"id" > ${isPostgres ? '$1' : '?'}`);
    }
    params.push(safeBatchSize);
    const limitPlaceholder = isPostgres ? `$${params.length}` : '?';

    const rows = (await executor.query(
      `SELECT "id", "chatIdAlt", "authorAlt", "metadata"
       FROM "messages"
       WHERE ${whereParts.join(' AND ')}
       ORDER BY "id" ASC
       LIMIT ${limitPlaceholder}`,
      params,
    )) as Array<{
      id: string;
      chatIdAlt: string | null;
      authorAlt: string | null;
      metadata: string | null;
    }>;

    if (rows.length === 0) break;

    const pending: PendingAltUpdate[] = [];
    for (const row of rows) {
      lastId = row.id;
      scanned += 1;
      const extracted = extractMessageAltFromMetadata(row.metadata);
      const chatIdAlt = row.chatIdAlt == null ? extracted.chatIdAlt : null;
      const authorAlt = row.authorAlt == null ? extracted.authorAlt : null;
      if (chatIdAlt === null && authorAlt === null) {
        skipped += 1;
        continue;
      }
      pending.push({ id: row.id, chatIdAlt, authorAlt });
    }

    for (let i = 0; i < pending.length; i += UPDATE_CHUNK_SIZE) {
      const chunk = pending.slice(i, i + UPDATE_CHUNK_SIZE);
      await applyAltUpdateChunk(executor, isPostgres, chunk);
      updated += chunk.length;
    }

    if (rows.length < safeBatchSize) break;
  }

  return { scanned, updated, skipped };
}
