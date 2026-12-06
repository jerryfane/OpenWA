import { DataSource } from 'typeorm';
import { Message, MessageDirection } from './entities/message.entity';
import { MessageAltBackfillService } from './message-alt-backfill.service';

describe('MessageAltBackfillService', () => {
  it('backfills legacy rows at boot when synchronize is true, is idempotent, skips when false, and never throws', async () => {
    // 1. Pre-column SQLite DB with legacy metadata rows -> synchronize adds NULL columns -> boot backfill fills them.
    const ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message],
      synchronize: false,
    });
    await ds.initialize();
    try {
      await ds.query(`
        CREATE TABLE "messages" (
          "id" varchar PRIMARY KEY NOT NULL,
          "sessionId" varchar NOT NULL,
          "waMessageId" varchar,
          "chatId" varchar NOT NULL,
          "chatName" varchar,
          "author" varchar,
          "from" varchar NOT NULL,
          "to" varchar NOT NULL,
          "body" text,
          "type" varchar NOT NULL DEFAULT ('text'),
          "direction" varchar NOT NULL DEFAULT ('outgoing'),
          "timestamp" bigint,
          "metadata" text,
          "mediaPath" varchar,
          "mediaMimetype" varchar,
          "status" varchar NOT NULL DEFAULT ('sent'),
          "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
        )
      `);
      await ds.query(
        `INSERT INTO "messages" ("id", "sessionId", "chatId", "from", "to", "direction", "metadata") VALUES
          ('m1', 's1', '999888777666@lid', '999888777666@lid', 'me@c.us', ?, '{"chatIdAlt":"628111000111@c.us"}'),
          ('m2', 's1', '120363@g.us', '120363@g.us', 'me@c.us', ?, '{"authorAlt":"628222000222@c.us"}')`,
        [MessageDirection.INCOMING, MessageDirection.INCOMING],
      );

      // Simulate TypeORM synchronize adding the new columns as NULL (migrationsRun is false).
      await ds.synchronize();
      const before: Array<{ id: string; chatIdAlt: string | null; authorAlt: string | null }> = await ds.query(
        `SELECT "id", "chatIdAlt", "authorAlt" FROM "messages" ORDER BY "id" ASC`,
      );
      expect(before).toEqual([
        { id: 'm1', chatIdAlt: null, authorAlt: null },
        { id: 'm2', chatIdAlt: null, authorAlt: null },
      ]);

      // When synchronize is false, service is a no-op.
      const svcDisabled = new MessageAltBackfillService(ds);
      await svcDisabled.onApplicationBootstrap();
      const stillNull: Array<{ id: string; chatIdAlt: string | null; authorAlt: string | null }> = await ds.query(
        `SELECT "id", "chatIdAlt", "authorAlt" FROM "messages" ORDER BY "id" ASC`,
      );
      expect(stillNull).toEqual(before);

      // When synchronize is true, service backfills the legacy rows and is idempotent on re-run.
      Object.assign(ds.options, { synchronize: true });
      const svcEnabled = new MessageAltBackfillService(ds);
      await svcEnabled.onApplicationBootstrap();
      const after: Array<{ id: string; chatIdAlt: string | null; authorAlt: string | null }> = await ds.query(
        `SELECT "id", "chatIdAlt", "authorAlt" FROM "messages" ORDER BY "id" ASC`,
      );
      expect(after).toEqual([
        { id: 'm1', chatIdAlt: '628111000111@c.us', authorAlt: null },
        { id: 'm2', chatIdAlt: null, authorAlt: '628222000222@c.us' },
      ]);
      await expect(svcEnabled.onApplicationBootstrap()).resolves.toBeUndefined();
    } finally {
      await ds.destroy();
    }

    // 2. Errors are logged and never thrown.
    const failingDs = {
      options: { type: 'better-sqlite3', synchronize: true },
      query: jest.fn().mockRejectedValue(new Error('disk full')),
    } as unknown as DataSource;
    const svcFailing = new MessageAltBackfillService(failingDs);
    await expect(svcFailing.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
