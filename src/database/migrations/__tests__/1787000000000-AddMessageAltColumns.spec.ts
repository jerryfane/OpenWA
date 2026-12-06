import { DataSource } from 'typeorm';
import { AddMessageAltColumns1787000000000 } from '../1787000000000-AddMessageAltColumns';
import { backfillMessageAltColumns } from '../../message-alt-backfill';

describe('AddMessageAltColumns migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await ds.initialize();
    await ds.query(`
      CREATE TABLE "messages" (
        "id" varchar PRIMARY KEY NOT NULL,
        "sessionId" varchar NOT NULL,
        "chatId" varchar NOT NULL,
        "author" varchar,
        "from" varchar NOT NULL,
        "to" varchar NOT NULL,
        "metadata" text
      )
    `);
    await ds.query(
      `INSERT INTO "messages" ("id", "sessionId", "chatId", "author", "from", "to", "metadata") VALUES
        ('m-dm', 's1', '999888777666@lid', NULL, '999888777666@lid', 'me@c.us', '{"chatIdAlt":"628111000111@c.us","isForwarded":true}'),
        ('m-grp', 's1', '120363@g.us', '555444333222@lid', '120363@g.us', 'me@c.us', '{"authorAlt":"628222000222@c.us"}'),
        ('m-both', 's1', '111@lid', '222@lid', '111@lid', 'me@c.us', '{"chatIdAlt":"628333@c.us","authorAlt":"628444@c.us"}'),
        ('m-none', 's1', '628555@c.us', NULL, '628555@c.us', 'me@c.us', NULL),
        ('m-badjson', 's1', '628666@c.us', NULL, '628666@c.us', 'me@c.us', 'not-json{"chatIdAlt":"bad"}'),
        ('m-nonstring', 's1', '628777@c.us', NULL, '628777@c.us', 'me@c.us', '{"chatIdAlt":123,"authorAlt":""}')
      `,
    );
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const columns = async (): Promise<string[]> => {
    const rows: Array<{ name: string }> = await ds.query(`PRAGMA table_info("messages")`);
    return rows.map(r => r.name);
  };

  const indexes = async (): Promise<string[]> => {
    const rows: Array<{ name: string }> = await ds.query(`PRAGMA index_list("messages")`);
    return rows.map(r => r.name);
  };

  it('adds chatIdAlt and authorAlt, backfills from metadata, creates the index, and reverses cleanly', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddMessageAltColumns1787000000000();

    await migration.up(runner);
    expect(await columns()).toEqual(expect.arrayContaining(['chatIdAlt', 'authorAlt']));
    expect(await indexes()).toContain('IDX_messages_sessionId_chatIdAlt');

    const rows = (await runner.query(
      `SELECT "id", "chatIdAlt", "authorAlt" FROM "messages" ORDER BY "id" ASC`,
    )) as Array<{ id: string; chatIdAlt: string | null; authorAlt: string | null }>;
    expect(rows).toEqual([
      { id: 'm-badjson', chatIdAlt: null, authorAlt: null },
      { id: 'm-both', chatIdAlt: '628333@c.us', authorAlt: '628444@c.us' },
      { id: 'm-dm', chatIdAlt: '628111000111@c.us', authorAlt: null },
      { id: 'm-grp', chatIdAlt: null, authorAlt: '628222000222@c.us' },
      { id: 'm-none', chatIdAlt: null, authorAlt: null },
      { id: 'm-nonstring', chatIdAlt: null, authorAlt: null },
    ]);

    await migration.down(runner);
    expect(await indexes()).not.toContain('IDX_messages_sessionId_chatIdAlt');
    expect(await columns()).not.toContain('chatIdAlt');
    expect(await columns()).not.toContain('authorAlt');
    await runner.release();
  });

  it('up() and down() are idempotent', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddMessageAltColumns1787000000000();

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();
    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();
    await runner.release();
  });

  it('backfills metadata with escaped NULs and skips unparseable rows across keyset pages without overwriting non-null values', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddMessageAltColumns1787000000000();

    // Add a row whose metadata contains an escaped NUL in an unrelated quote body (valid simple-json
    // that previously broke Postgres ::jsonb with SQLSTATE 22P05) plus a row that already has a
    // non-null chatIdAlt (must never be overwritten).
    await ds.query(
      `INSERT INTO "messages" ("id", "sessionId", "chatId", "author", "from", "to", "metadata") VALUES
        ('m-nul', 's1', '777888999000@lid', NULL, '777888999000@lid', 'me@c.us', ?),
        ('m-keep', 's1', '123456@lid', NULL, '123456@lid', 'me@c.us', '{"chatIdAlt":"628999@c.us"}')`,
      [JSON.stringify({ chatIdAlt: '628000111222@c.us', quote: { body: 'quoted\u0000text' } })],
    );

    // Pre-add columns and seed m-keep with an existing non-null chatIdAlt to verify no overwrite.
    await runner.query(`ALTER TABLE "messages" ADD COLUMN "chatIdAlt" varchar NULL`);
    await runner.query(`ALTER TABLE "messages" ADD COLUMN "authorAlt" varchar NULL`);
    await runner.query(`UPDATE "messages" SET "chatIdAlt" = '628111existing@c.us' WHERE "id" = 'm-keep'`);

    // Exercise keyset pagination across multiple pages with batchSize=2.
    const stats = await backfillMessageAltColumns(runner, 2);
    expect(stats.updated).toBe(4);
    expect(stats.skipped).toBeGreaterThanOrEqual(2); // m-badjson, m-nonstring, m-keep

    const rows = (await runner.query(
      `SELECT "id", "chatIdAlt", "authorAlt" FROM "messages" WHERE "id" IN ('m-nul', 'm-badjson', 'm-keep') ORDER BY "id" ASC`,
    )) as Array<{ id: string; chatIdAlt: string | null; authorAlt: string | null }>;
    expect(rows).toEqual([
      { id: 'm-badjson', chatIdAlt: null, authorAlt: null },
      { id: 'm-keep', chatIdAlt: '628111existing@c.us', authorAlt: null },
      { id: 'm-nul', chatIdAlt: '628000111222@c.us', authorAlt: null },
    ]);

    // Second run is a clean idempotent no-op (0 updated).
    const rerun = await backfillMessageAltColumns(runner, 2);
    expect(rerun.updated).toBe(0);

    await migration.down(runner);
    await runner.release();
  });
});
