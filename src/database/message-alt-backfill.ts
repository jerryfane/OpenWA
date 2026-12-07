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

export function normalizeAltString(value: unknown): string | null {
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

/** One large row's metadata, read on its own so a page never holds more than one of them. */
async function readLargeMetadata(
  executor: QueryRunner | DataSource,
  isPostgres: boolean,
  id: string,
): Promise<unknown> {
  const rows = (await executor.query(`SELECT "metadata" FROM "messages" WHERE "id" = ${isPostgres ? '$1' : '?'}`, [
    id,
  ])) as Array<{ metadata: unknown }>;
  return rows[0]?.metadata ?? null;
}

/**
 * Rows up to this many characters arrive with the page and are parsed there, so a page holds at
 * most `batchSize * PAGE_PARSE_MAX_CHARS`. Larger rows (inline media) are read and parsed one at a
 * time, so memory never exceeds one such row: the same row the application already loads and
 * parses whole whenever it lists messages.
 */
const PAGE_PARSE_MAX_CHARS = 262_144;

/**
 * Idempotently backfills `messages.chatIdAlt` and `messages.authorAlt` from `messages.metadata`
 * without database JSON parsing and with bounded memory.
 *
 * Why no `json_extract` / `::json`: the database JSON parsers do not share the application's
 * `JSON.parse` semantics (PostgreSQL rejects `\u0000` and lone-surrogate escapes that
 * `JSON.stringify` legitimately writes; SQLite returns arrays/objects as text). One unrelated field
 * must never abort the upgrade. Every row is read with `extractMessageAltFromMetadata`: the same
 * top-level semantics as restore, whatever the key order (later writers append e.g. `reactions`).
 *
 * Only rows whose alternate is NULL and whose metadata mentions that key qualify, so enriched or
 * keyless rows are not rescanned on later boots.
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
      `SELECT "id",
              CASE WHEN "chatIdAlt" IS NULL THEN 1 ELSE 0 END AS "needChat",
              CASE WHEN "authorAlt" IS NULL THEN 1 ELSE 0 END AS "needAuthor",
              CASE WHEN length("metadata") <= ${PAGE_PARSE_MAX_CHARS} THEN "metadata" END AS "small"
       FROM "messages"
       WHERE ${whereParts.join(' AND ')}
       ORDER BY "id" ASC
       LIMIT ${limitPlaceholder}`,
      params,
    )) as Array<{ id: string; needChat: unknown; needAuthor: unknown; small: unknown }>;

    if (rows.length === 0) break;

    const pending: PendingAltUpdate[] = [];
    for (const row of rows) {
      lastId = row.id;
      scanned += 1;
      const found = extractMessageAltFromMetadata(
        typeof row.small === 'string' ? row.small : await readLargeMetadata(executor, isPostgres, row.id),
      );
      const chatIdAlt = Number(row.needChat) === 1 ? found.chatIdAlt : null;
      const authorAlt = Number(row.needAuthor) === 1 ? found.authorAlt : null;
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
