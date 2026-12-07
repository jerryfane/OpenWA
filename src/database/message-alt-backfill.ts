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

/** Literal key spellings written by `JSON.stringify` (no whitespace). Both are 12 characters. */
const ALT_KEYS = { chatIdAlt: '"chatIdAlt":', authorAlt: '"authorAlt":' } as const;
/** Characters fetched after the key: generous for any JID, bounded regardless of metadata size. */
const ALT_SNIPPET_LENGTH = 320;
// A JSON string literal as `JSON.stringify` writes it; raw control characters are invalid in JSON.
// eslint-disable-next-line no-control-regex
const JSON_STRING_LITERAL = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/;

/**
 * Parses the alternate out of a bounded snippet that starts at the key (`"chatIdAlt":"…"`), using
 * `JSON.parse` on the string literal only. Anything else (non-string value, literal cut off by the
 * snippet bound, invalid escape) resolves to `null`.
 */
function parseAltSnippet(snippet: unknown, key: string): string | null {
  if (typeof snippet !== 'string' || !snippet.startsWith(key)) return null;
  const literal = JSON_STRING_LITERAL.exec(snippet.slice(key.length))?.[0];
  if (!literal) return null;
  try {
    return normalizeAltString(JSON.parse(literal));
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
 * with bounded memory, without ever parsing a whole metadata document in the database or in Node.
 *
 * Why text extraction instead of `json_extract` / `::json`: the database JSON parsers do not share
 * the application's `JSON.parse` semantics (PostgreSQL rejects `\u0000` and lone-surrogate escapes
 * that `JSON.stringify` legitimately writes, e.g. an emoji split at a button-label limit; SQLite
 * returns arrays/objects as text). One unrelated field must never abort the upgrade.
 *
 * Per row, SQL returns only a short snippet starting at the literal key `"chatIdAlt":` /
 * `"authorAlt":` plus how often that key occurs. Inside a JSON string every `"` is escaped, so an
 * unescaped `"chatIdAlt":` is always an object key. The application writes each key once, at the
 * top level (`buildMessageMetadata`); a row where the key occurs more than once is ambiguous and
 * skipped. Only rows whose alternate is NULL and whose metadata contains the key qualify, so
 * enriched or keyless rows are not rescanned on later boots.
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
  const position = isPostgres ? 'strpos' : 'instr';

  let scanned = 0;
  let updated = 0;
  let skipped = 0;
  let lastId: string | null = null;

  const snippetColumns = (column: keyof typeof ALT_KEYS): string => {
    const key = `'${ALT_KEYS[column]}'`;
    return `CASE WHEN "${column}" IS NULL
         THEN substr("metadata", ${position}("metadata", ${key}), ${ALT_SNIPPET_LENGTH}) END AS "${column}Snippet",
       CASE WHEN "${column}" IS NULL
         THEN (length("metadata") - length(replace("metadata", ${key}, ''))) / ${ALT_KEYS[column].length} END AS "${column}KeyCount"`;
  };
  const extractColumns = `${snippetColumns('chatIdAlt')}, ${snippetColumns('authorAlt')}`;
  const fromRow = (snippet: unknown, keyCount: unknown, column: keyof typeof ALT_KEYS): string | null =>
    Number(keyCount) === 1 ? parseAltSnippet(snippet, ALT_KEYS[column]) : null;

  for (;;) {
    const params: unknown[] = [];
    const whereParts = [
      // `JSON.stringify` of an object always starts with `{`; anything else is not app metadata.
      `"metadata" LIKE '{%'`,
      `(("chatIdAlt" IS NULL AND "metadata" LIKE '%"chatIdAlt":%') OR ("authorAlt" IS NULL AND "metadata" LIKE '%"authorAlt":%'))`,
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
      chatIdAltSnippet: unknown;
      chatIdAltKeyCount: unknown;
      authorAltSnippet: unknown;
      authorAltKeyCount: unknown;
    }>;

    if (rows.length === 0) break;

    const pending: PendingAltUpdate[] = [];
    for (const row of rows) {
      lastId = row.id;
      scanned += 1;
      const chatIdAlt = fromRow(row.chatIdAltSnippet, row.chatIdAltKeyCount, 'chatIdAlt');
      const authorAlt = fromRow(row.authorAltSnippet, row.authorAltKeyCount, 'authorAlt');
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
