import { ConfigService } from '@nestjs/config';
import { Repository, In } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { buildMessageMetadata } from './message-row.mapper';
import { resolveFeatureFlags } from '../../config/feature-flags';
import { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import { LoggerService } from '../../common/services/logger.service';
import { resolveMessageRetentionCutoff } from '../message/message-retention.service';
import { resolveJidCandidates } from '../../engine/identity/jid-candidates';

interface AltPairEntry {
  waMessageId: string;
  primary: string;
  alt: string;
}

interface ResolvedAltPairEntry extends AltPairEntry {
  primarySpellings: string[];
  altSpellings: string[];
}

const ALT_FILL_CHUNK = 40;

/**
 * Idempotently fills a NULL alternate column (`chatIdAlt` or `authorAlt`) on existing rows for a
 * batch of history messages carrying `(primary, alt)` pairs.
 *
 * The stored alternate is chosen relative to the **stored** primary column (`chatId` or `author`),
 * not the replay's primary: if stored primary matches one member's own normalized spellings (no
 * directory expansion), the other member is stored. This guarantees the stored alternate is never
 * a self-alternate (LID/LID), never overwrites a non-NULL value, never touches content/other
 * columns, and is race-free even when live delivery wins the `orIgnore()` insert.
 */
async function fillHistoryAltColumn(
  messageRepository: Repository<Message>,
  sessionId: string,
  primaryColumn: 'chatId' | 'author',
  altColumn: 'chatIdAlt' | 'authorAlt',
  entries: AltPairEntry[],
  isLive: () => boolean,
): Promise<void> {
  if (entries.length === 0) return;

  const resolved: ResolvedAltPairEntry[] = [];
  for (const entry of entries) {
    const primarySpellings = await resolveJidCandidates(entry.primary);
    const altSpellings = await resolveJidCandidates(entry.alt);
    const altSet = new Set(altSpellings);
    // Skip degenerate pairs whose own spellings overlap so a row can never store itself as alt.
    if (primarySpellings.some(s => altSet.has(s))) {
      continue;
    }
    resolved.push({ ...entry, primarySpellings, altSpellings });
  }
  if (resolved.length === 0) return;

  const isPostgres = messageRepository.manager?.connection?.options?.type === 'postgres';

  for (let i = 0; i < resolved.length; i += ALT_FILL_CHUNK) {
    if (!isLive()) break;
    const batch = resolved.slice(i, i + ALT_FILL_CHUNK);
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return isPostgres ? `$${params.length}` : '?';
    };

    const whenClauses = batch.map(item => {
      const waIdParam = bind(item.waMessageId);
      const pIn = item.primarySpellings.map(bind).join(', ');
      const altParam = bind(item.alt);
      const aIn = item.altSpellings.map(bind).join(', ');
      const primaryParam = bind(item.primary);
      return (
        `WHEN ${waIdParam} THEN CASE ` +
        `WHEN "${primaryColumn}" IN (${pIn}) THEN ${altParam} ` +
        `WHEN "${primaryColumn}" IN (${aIn}) THEN ${primaryParam} ` +
        `END`
      );
    });

    const sessionParam = bind(sessionId);
    // Each row qualifies only through its own pair, so rows whose CASE would yield NULL are never
    // physically updated (no spurious writes or triggers).
    const ownPairMatches = batch
      .map(item => {
        const waIdParam = bind(item.waMessageId);
        const spellings = [...new Set([...item.primarySpellings, ...item.altSpellings])].map(bind).join(', ');
        return `("waMessageId" = ${waIdParam} AND "${primaryColumn}" IN (${spellings}))`;
      })
      .join(' OR ');

    await messageRepository.query(
      `UPDATE "messages" ` +
        `SET "${altColumn}" = CASE "waMessageId" ${whenClauses.join(' ')} END ` +
        `WHERE "sessionId" = ${sessionParam} ` +
        `AND "${altColumn}" IS NULL ` +
        `AND (${ownPairMatches})`,
      params,
    );
  }
}

/**
 * Persist pre-connection history into the `messages` table for the chat view, without webhook/hook/ws
 * dispatch (it predates the live session). De-duplicated by `waMessageId` so re-syncs never duplicate.
 */
export async function persistHistoryMessages(
  messageRepository: Repository<Message>,
  configService: ConfigService | undefined,
  id: string,
  messages: IncomingMessage[],
  logger: LoggerService,
  isLive: () => boolean,
): Promise<void> {
  const storeEphemeralMessages = resolveFeatureFlags(configService).storeEphemeralMessages;
  // Rows are stamped with WhatsApp's own time below, so history older than the retention window
  // would be written only for the next prune to delete it again.
  const retentionCutoffMs = resolveMessageRetentionCutoff()?.getTime();
  const byId = new Map<string, IncomingMessage>();
  for (const m of messages) {
    // Need an id to de-dup; chatId/from/to are NOT NULL; status/story posts aren't chats.
    if (!m.id || m.isStatusBroadcast || !m.chatId || !m.from || !m.to) {
      continue;
    }
    // Mirror the live onMessage guard: skip disappearing messages when the operator opted out, so a
    // history backfill can't bypass STORE_EPHEMERAL_MESSAGES=false. No-op when the flag is at its
    // default (true); only a message with a positive timer is dropped, never a regular one.
    if (!storeEphemeralMessages && (m.ephemeralDuration ?? 0) > 0) {
      continue;
    }
    if (retentionCutoffMs !== undefined && m.timestamp && m.timestamp * 1000 < retentionCutoffMs) {
      continue;
    }
    byId.set(m.id, m);
  }
  if (byId.size === 0) {
    return;
  }
  // Chunk the dedup query: a batch can be thousands, past SQLite's bound-variable limit for IN (...).
  const ids = [...byId.keys()];
  const CHUNK = 400;
  let inserted = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunkIds = ids.slice(i, i + CHUNK);
    const existing = await messageRepository.find({
      where: { sessionId: id, waMessageId: In(chunkIds) },
      select: { waMessageId: true },
    });
    // A delete() can retire the engine while a large batch works through its chunks; its transaction
    // has then already cleared this session's messages, and a row inserted after it (no FK) would
    // never be reaped. Same re-check the live inbound path makes after its awaits.
    if (!isLive()) break;
    const seen = new Set(existing.map(r => r.waMessageId));
    const rows = chunkIds
      .filter(x => !seen.has(x))
      .map(x => {
        const m = byId.get(x)!;
        const metadata = buildMessageMetadata(m, true);
        const row = messageRepository.create({
          sessionId: id,
          waMessageId: m.id,
          chatId: m.chatId,
          chatIdAlt: m.chatIdAlt,
          // Group poster for inbound rows only — the account's own backfilled group messages must
          // not carry author (the column's contract is "null on outgoing echoes").
          author: m.fromMe ? undefined : m.author,
          authorAlt: m.fromMe ? undefined : m.authorAlt,
          from: m.from,
          to: m.to,
          body: m.body,
          type: m.type,
          direction: m.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
          timestamp: m.timestamp,
          status: MessageStatus.SENT,
          metadata,
        });
        // The chat panel orders by createdAt; stamp the real time so history sorts correctly.
        if (m.timestamp) {
          row.createdAt = new Date(m.timestamp * 1000);
        }
        return row;
      });
    if (rows.length) {
      // Insert-or-ignore: a live onMessage insert can land between the `seen` SELECT above and this
      // write, colliding on UNIQUE(sessionId, waMessageId). orIgnore skips the collision instead of
      // throwing and aborting the whole batch (history is best-effort, persist-never-dispatch).
      await messageRepository
        .createQueryBuilder()
        .insert()
        .values(rows as unknown as QueryDeepPartialEntity<Message>[])
        .orIgnore()
        .execute();
      inserted += rows.length;
    }
    if (!isLive()) break;

    // Run one idempotent fill pass for every message in this chunk carrying an alt pair (whether
    // inserted, skipped by dedup, or beaten in an `orIgnore()` race by live delivery).
    const chatEntries: AltPairEntry[] = [];
    const authorEntries: AltPairEntry[] = [];
    for (const waId of chunkIds) {
      const m = byId.get(waId)!;
      if (m.chatId && m.chatIdAlt) {
        chatEntries.push({ waMessageId: m.id, primary: m.chatId, alt: m.chatIdAlt });
      }
      if (!m.fromMe && m.author && m.authorAlt) {
        authorEntries.push({ waMessageId: m.id, primary: m.author, alt: m.authorAlt });
      }
    }
    await fillHistoryAltColumn(messageRepository, id, 'chatId', 'chatIdAlt', chatEntries, isLive);
    await fillHistoryAltColumn(messageRepository, id, 'author', 'authorAlt', authorEntries, isLive);
  }
  if (inserted) {
    logger.log(`Persisted ${inserted} history message(s)`, {
      sessionId: id,
      inserted,
      action: 'history_messages_persisted',
    });
  }
}
