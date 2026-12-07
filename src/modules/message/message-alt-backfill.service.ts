import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { backfillMessageAltColumns } from '../../database/message-alt-backfill';

/**
 * Boot-time backfill for `messages.chatIdAlt` / `messages.authorAlt` when the data connection runs
 * with `synchronize: true` (e.g. SQLite under `DATABASE_SYNCHRONIZE=true`, where `app.module.ts`
 * disables `migrationsRun`). TypeORM synchronize adds the new columns as NULL without running the
 * migration's backfill, so this runs the same idempotent backfill once at boot.
 */
@Injectable()
export class MessageAltBackfillService implements OnApplicationBootstrap {
  private readonly logger = createLogger('MessageAltBackfill');

  constructor(
    @InjectDataSource('data')
    private readonly dataSource: DataSource,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.dataSource.options.synchronize) return;
    try {
      const { scanned, updated, skipped } = await backfillMessageAltColumns(this.dataSource);
      if (updated > 0) {
        this.logger.log(
          `Backfilled ${updated} message row(s) with alt columns (scanned=${scanned}, skipped=${skipped})`,
          { action: 'message_alt_backfill', scanned, updated, skipped },
        );
      }
    } catch (error) {
      // Non-fatal: new rows populate the columns directly; only legacy rows are affected.
      this.logger.error(
        'Failed to backfill message alt columns in synchronize mode',
        error instanceof Error ? error.stack : String(error),
        { action: 'message_alt_backfill_failed' },
      );
    }
  }
}
