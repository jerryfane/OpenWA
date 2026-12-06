import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds nullable `chatIdAlt` and `authorAlt` columns to `messages`, indexes `(sessionId, chatIdAlt)`,
 * and backfills both columns from existing `metadata.chatIdAlt` / `metadata.authorAlt` JSON entries.
 *
 * A first-sync history DM can arrive under a LID (`<digits>@lid`) whose phone is known only from
 * that history batch's `lidPnMappings`. Storing the row's own alternates as columns lets
 * `MessageService.getMessages` match them on phone-filtered reads without writing history pairs into
 * the global `lid_mappings` identity directory.
 *
 * `metadata` is `simple-json` (stored as `text` on both SQLite and PostgreSQL — see
 * `src/common/utils/column-types.ts`), so the Postgres backfill casts `metadata::jsonb` after
 * guarding for JSON-object text, while SQLite uses `json_valid`/`json_type`/`json_extract`.
 *
 * NOTE: the column existence check avoids `queryRunner.getTable('messages')` — since the FTS
 * migration added the STORED generated column `body_ts`, loading that table's metadata on Postgres
 * sends TypeORM looking for `typeorm_metadata`, which nothing in this migration context creates.
 */
export class AddMessageAltColumns1787000000000 implements MigrationInterface {
  name = 'AddMessageAltColumns1787000000000';

  private async hasColumn(queryRunner: QueryRunner, name: string): Promise<boolean> {
    if (queryRunner.dataSource.options.type === 'postgres') {
      const rows = (await queryRunner.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = '${name}'`,
      )) as unknown[];
      return rows.length > 0;
    }
    const rows = (await queryRunner.query(`PRAGMA table_info("messages")`)) as Array<{ name: string }>;
    return rows.some(r => r.name === name);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const isPostgres = queryRunner.dataSource.options.type === 'postgres';
    if (isPostgres) {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }

    if (!(await this.hasColumn(queryRunner, 'chatIdAlt'))) {
      await queryRunner.query(`ALTER TABLE "messages" ADD COLUMN "chatIdAlt" varchar NULL`);
    }
    if (!(await this.hasColumn(queryRunner, 'authorAlt'))) {
      await queryRunner.query(`ALTER TABLE "messages" ADD COLUMN "authorAlt" varchar NULL`);
    }

    if (isPostgres) {
      await queryRunner.query(`
        UPDATE "messages"
        SET
          "chatIdAlt" = COALESCE(
            "chatIdAlt",
            CASE
              WHEN jsonb_typeof("metadata"::jsonb -> 'chatIdAlt') = 'string'
              THEN NULLIF("metadata"::jsonb ->> 'chatIdAlt', '')
            END
          ),
          "authorAlt" = COALESCE(
            "authorAlt",
            CASE
              WHEN jsonb_typeof("metadata"::jsonb -> 'authorAlt') = 'string'
              THEN NULLIF("metadata"::jsonb ->> 'authorAlt', '')
            END
          )
        WHERE "metadata" IS NOT NULL
          AND ("chatIdAlt" IS NULL OR "authorAlt" IS NULL)
          AND left(btrim("metadata"), 1) = '{'
          AND (
            "metadata" LIKE '%"chatIdAlt"%'
            OR "metadata" LIKE '%"authorAlt"%'
          )
      `);
    } else {
      await queryRunner.query(`
        UPDATE "messages"
        SET
          "chatIdAlt" = COALESCE(
            "chatIdAlt",
            CASE
              WHEN json_valid("metadata") AND json_type("metadata", '$.chatIdAlt') = 'text'
              THEN NULLIF(json_extract("metadata", '$.chatIdAlt'), '')
            END
          ),
          "authorAlt" = COALESCE(
            "authorAlt",
            CASE
              WHEN json_valid("metadata") AND json_type("metadata", '$.authorAlt') = 'text'
              THEN NULLIF(json_extract("metadata", '$.authorAlt'), '')
            END
          )
        WHERE "metadata" IS NOT NULL
          AND ("chatIdAlt" IS NULL OR "authorAlt" IS NULL)
          AND (
            "metadata" LIKE '%"chatIdAlt"%'
            OR "metadata" LIKE '%"authorAlt"%'
          )
      `);
    }

    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_messages_sessionId_chatIdAlt" ON "messages" ("sessionId", "chatIdAlt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_messages_sessionId_chatIdAlt"`);
    if (await this.hasColumn(queryRunner, 'authorAlt')) {
      await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "authorAlt"`);
    }
    if (await this.hasColumn(queryRunner, 'chatIdAlt')) {
      await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "chatIdAlt"`);
    }
  }
}
