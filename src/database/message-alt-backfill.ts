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

const PG_NUL_SENTINEL = '__OPENWA_NUL__';

export function normalizeAltString(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null;
  return value;
}

function parseJsonTokenAlt(token: unknown): string | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(token);
    if (typeof parsed === 'string' && parsed.includes(PG_NUL_SENTINEL)) return null;
    return normalizeAltString(parsed);
  } catch {
    return null;
  }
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
    chatIdAlt: normalizeAltString(bag.chatIdAlt),
    authorAlt: normalizeAltString(bag.authorAlt),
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
 * Idempotently backfills `messages.chatIdAlt` and `messages.authorAlt` from `messages.metadata`
 * with bounded memory (never loads whole `metadata` into Node).
 *
 * Keyset-paginates over `id`, qualifies only rows whose applicable alternate is NULL AND whose
 * metadata contains that key (so an already-enriched DM without `authorAlt` never qualifies on
 * subsequent boots), extracts only the two small alt values in SQL:
 * - SQLite: `json_extract(metadata, '$.chatIdAlt')` / `'$.authorAlt'` guarded by
 *   `json_valid(metadata)` and `json_type(metadata) = 'object'`;
 * - PostgreSQL: `(metadata::json -> 'chatIdAlt')::text` / `'authorAlt'` (`json`, not `jsonb`,
 *   so `\u0000` inside unrelated fields like `quote.body` is accepted) guarded by a `{...}` shape
 *   prefilter (`left(btrim(metadata), 1) = '{' AND right(btrim(metadata), 1) = '}'`), returning
 *   the raw JSON token which is `JSON.parse`d and validated (non-empty, NUL-free string) in JS.
 *
 * Lives outside `src/database/migrations/` because TypeORM's migration glob loader instantiates
 * every exported function in `migrations/` as a constructor.
 */
export async function backfillMessageAltColumns(
  executor: QueryRunner | DataSource,
  batchSize = 200,
): Promise<MessageAltBackfillResult> {
  const dbType = 'dataSource' in executor ? executor.dataSource.options.type : executor.options.type;
  const isPostgres = dbType === 'postgres';
  const safeBatchSize = Math.max(1, Math.trunc(batchSize));

  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let lastId: string | null = null;

  // PostgreSQL's `json -> key` operator still unescapes string tokens during parsing and throws
  // SQLSTATE 22P05 (`\u0000 cannot be converted to text`) if any string in the object contains an
  // escaped NUL (`\u0000`, e.g. inside `quote.body`). Neutralizing odd-backslash `\u0000` escapes
  // into a sentinel before `::json -> ...` keeps the statement running for rows with NULs in
  // unrelated fields while still letting JS detect and skip a NUL inside the alt value itself.
  const pgSafeJson = `regexp_replace("metadata", '(?<!\\\\)((?:\\\\\\\\)*)\\\\u0000', '\\1${PG_NUL_SENTINEL}', 'g')::json`;
  const extractColumns = isPostgres
    ? `CASE
         WHEN "chatIdAlt" IS NULL AND left(btrim("metadata"), 1) = '{' AND right(btrim("metadata"), 1) = '}'
         THEN (${pgSafeJson} -> 'chatIdAlt')::text
       END AS "extractedChatIdAlt",
       CASE
         WHEN "authorAlt" IS NULL AND left(btrim("metadata"), 1) = '{' AND right(btrim("metadata"), 1) = '}'
         THEN (${pgSafeJson} -> 'authorAlt')::text
       END AS "extractedAuthorAlt"`
    : `CASE
         WHEN "chatIdAlt" IS NULL AND json_valid("metadata") AND json_type("metadata") = 'object'
         THEN json_extract("metadata", '$.chatIdAlt')
       END AS "extractedChatIdAlt",
       CASE
         WHEN "authorAlt" IS NULL AND json_valid("metadata") AND json_type("metadata") = 'object'
         THEN json_extract("metadata", '$.authorAlt')
       END AS "extractedAuthorAlt"`;

  for (;;) {
    const params: unknown[] = [];
    const whereParts = [
      `"metadata" IS NOT NULL`,
      `(("chatIdAlt" IS NULL AND "metadata" LIKE '%"chatIdAlt"%') OR ("authorAlt" IS NULL AND "metadata" LIKE '%"authorAlt"%'))`,
    ];
    if (lastId !== null) {
      params.push(lastId);
      whereParts.push(`"id" > ${isPostgres ? '$1' : '?'}`);
    }
    params.push(safeBatchSize);
    const limitPlaceholder = isPostgres ? `$${params.length}` : '?';

    const rows = (await executor.query(
      `SELECT "id", "chatIdAlt", "authorAlt", ${extractColumns}
       FROM "messages"
       WHERE ${whereParts.join(' AND ')}
       ORDER BY "id" ASC
       LIMIT ${limitPlaceholder}`,
      params,
    )) as Array<{
      id: string;
      chatIdAlt: string | null;
      authorAlt: string | null;
      extractedChatIdAlt: unknown;
      extractedAuthorAlt: unknown;
    }>;

    if (rows.length === 0) break;

    const pending: PendingAltUpdate[] = [];
    for (const row of rows) {
      lastId = row.id;
      scanned += 1;
      const chatIdAlt =
        row.chatIdAlt == null
          ? isPostgres
            ? parseJsonTokenAlt(row.extractedChatIdAlt)
            : normalizeAltString(row.extractedChatIdAlt)
          : null;
      const authorAlt =
        row.authorAlt == null
          ? isPostgres
            ? parseJsonTokenAlt(row.extractedAuthorAlt)
            : normalizeAltString(row.extractedAuthorAlt)
          : null;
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
