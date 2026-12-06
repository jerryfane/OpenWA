import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { IncomingMessage } from '../interfaces/whatsapp-engine.interface';
import { BaileysHistory, BaileysHistoryHost } from './baileys-history';

/**
 * `groupFetchAllParticipating` yields `{}` for BOTH an unanswered query and an account with no groups —
 * the same ambiguity `getGroups` is bounded against in baileys-groups.ts. Nothing in the VALUE separates
 * them, so only a clock we own can.
 *
 * That makes the stub shape load-bearing: a stub resolving `{}` immediately models the BENIGN case, and
 * a test built on it passes with or without a deadline. The unanswered case has to be modelled as a
 * promise that does not settle, with the clock advanced past the budget.
 */

// The real ALL_WA_PATCH_NAMES, so the snapshot pull below is asserted against the collection the
// code actually names rather than against a list contrived to exclude it.
const PATCH_NAMES = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'] as const;

function history(sock: Record<string, unknown> = {}, opts: { contactCount?: number } = {}) {
  const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() };
  const upsertChats = jest.fn();
  const socket = {
    authState: {
      creds: { accountSyncCounter: 0 },
      keys: { set: jest.fn().mockResolvedValue(undefined) },
    },
    resyncAppState: jest.fn().mockResolvedValue(undefined),
    ...sock,
  };
  const host = {
    getSocket: () => socket as unknown as WASocket,
    logger,
    upsertChats,
    contactCount: () => opts.contactCount ?? 0,
    loadLib: () => Promise.resolve({ ALL_WA_PATCH_NAMES: [...PATCH_NAMES] }),
  } as unknown as BaileysHistoryHost;
  return { history: new BaileysHistory(host), logger, upsertChats, socket };
}

const groupWarnCount = (logger: { warn: jest.Mock }): number =>
  (logger.warn.mock.calls as unknown[][]).filter(call => String(call[0]).includes('Group name hydration')).length;

describe('hydrateNames', () => {
  afterEach(() => jest.useRealTimers());

  it('reports a group query WhatsApp never answered instead of finishing silently', async () => {
    jest.useFakeTimers();
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn(() => new Promise<never>(() => undefined)),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    const settled = h.hydrateNames();
    await jest.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(upsertChats).not.toHaveBeenCalled();
    expect(groupWarnCount(logger)).toBe(1);
  });

  it('stays quiet when WhatsApp answers that the account has no groups', async () => {
    // The benign twin of the case above, and the reason the deadline must not simply warn on an empty
    // result: this answer ARRIVED, so it is not a failure and must not be reported as one.
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    await h.hydrateNames();

    expect(upsertChats).not.toHaveBeenCalled();
    expect(groupWarnCount(logger)).toBe(0);
  });

  it('hydrates the names an answered query returns', async () => {
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn().mockResolvedValue({
        '1@g.us': { id: '1@g.us', subject: 'Engineering' },
        '2@g.us': { id: '2@g.us' },
      }),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    await h.hydrateNames();

    // The subject-less group is skipped: a chat row with no name is worse than no row.
    expect(upsertChats).toHaveBeenCalledWith([{ id: '1@g.us', name: 'Engineering' }]);
    expect(groupWarnCount(logger)).toBe(0);
  });

  it('still runs the app-state resync after an unanswered group query', async () => {
    // The two steps are independent best-effort work. Bounding the first exists partly so the second is
    // reached on the repo's own budget rather than the library's much longer default.
    jest.useFakeTimers();
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history({
      groupFetchAllParticipating: jest.fn(() => new Promise<never>(() => undefined)),
      resyncAppState,
    });

    const settled = h.hydrateNames();
    await jest.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(resyncAppState).toHaveBeenCalledTimes(1);
    expect(resyncAppState).toHaveBeenCalledWith([...PATCH_NAMES], false);
  });

  it('re-pulls the address-book snapshot on the first reconnect of a process', async () => {
    // Baileys skips history + app-state snapshot once accountSyncCounter > 0. The gateway store is
    // in-memory, so a process restart would otherwise leave GET /contacts empty forever.
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 1 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames();

    // Only the contact collection is snapshotted; the others keep their versions and the ordinary
    // incremental resync still runs afterwards.
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ 'app-state-sync-version': { critical_unblock_low: null } });
    expect(resyncAppState.mock.calls).toEqual([
      [['critical_unblock_low'], true],
      [[...PATCH_NAMES], false],
    ]);
  });

  it('pulls the snapshot even when contacts are already held, since a partial address book cannot be counted', async () => {
    // The initial sync's buffer folds an app-state contacts.upsert into the history record of the
    // same id, and a history name is stripped as a chat title, so saved names go missing while the
    // store still holds plenty of contacts. A count-based gate reads that as "nothing to repair".
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 3 }, keys: { set } },
      },
      { contactCount: 12 },
    );

    await h.hydrateNames();

    expect(set).toHaveBeenCalledWith({ 'app-state-sync-version': { critical_unblock_low: null } });
    expect(resyncAppState).toHaveBeenCalledWith(['critical_unblock_low'], true);
  });

  it('pulls the snapshot once per process, not on every reconnect', async () => {
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 3 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames();
    await h.hydrateNames();

    expect(set).toHaveBeenCalledTimes(1);
    expect(resyncAppState.mock.calls.filter(([, initial]) => initial === true)).toHaveLength(1);
  });

  it('retries the snapshot on the next reconnect when the pull itself failed', async () => {
    // The once-per-instance flag is set BEFORE the await so two connects cannot pull concurrently,
    // which means a failed pull would otherwise spend the one attempt this instance gets and leave
    // the address book empty until a process restart.
    const set = jest.fn().mockRejectedValueOnce(new Error('socket closed')).mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 1 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames(); // the pull throws and is swallowed by the outer catch
    expect(set).toHaveBeenCalledTimes(1);
    expect(resyncAppState.mock.calls.filter(([, initial]) => initial === true)).toHaveLength(0);

    await h.hydrateNames();
    expect(set).toHaveBeenCalledTimes(2);
    expect(resyncAppState).toHaveBeenCalledWith(['critical_unblock_low'], true);
  });

  it('uses the incremental resync on a first link (accountSyncCounter is still 0)', async () => {
    // First connect still has Baileys' own snapshot path in flight; forcing another snapshot would
    // race it. The lifecycle pulls the address book once that initial sync has gone quiet instead.
    const set = jest.fn().mockResolvedValue(undefined);
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history(
      {
        groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
        resyncAppState,
        authState: { creds: { accountSyncCounter: 0 }, keys: { set } },
      },
      { contactCount: 0 },
    );

    await h.hydrateNames();

    expect(set).not.toHaveBeenCalled();
    expect(resyncAppState).toHaveBeenCalledWith([...PATCH_NAMES], false);
  });
});

describe('captureHistoryMessages', () => {
  function historyForCapture(
    opts: {
      selfJid?: string;
      selfLid?: string;
      lidToPhone?: Record<string, string>;
      loadLib?: BaileysHistoryHost['loadLib'];
    } = {},
  ) {
    const captured: IncomingMessage[][] = [];
    const lidToPhone = opts.lidToPhone ?? {};
    const getSocket = jest.fn(() => {
      throw new Error('captureHistoryMessages must not call throwing getSocket()');
    });
    const selfIdentity = jest.fn(() => ({
      jid: opts.selfJid ?? '628000000000@c.us',
      lid: opts.selfLid ?? '777666555444:2@lid',
    }));
    const defaultLoadLib: BaileysHistoryHost['loadLib'] = () =>
      Promise.resolve({
        normalizeMessageContent: (m: unknown) => m,
        getContentType: (m: Record<string, unknown>) => Object.keys(m)[0],
      } as unknown as Awaited<ReturnType<BaileysHistoryHost['loadLib']>>);
    const host: BaileysHistoryHost = {
      getSocket,
      logger: {
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
        error: jest.fn(),
      } as unknown as BaileysHistoryHost['logger'],
      toNeutralJid: (jid: string) => {
        const bare = jid.split('@')[0].split(':')[0];
        if (jid.endsWith('@lid')) {
          return lidToPhone[`${bare}@lid`] ?? `${bare}@lid`;
        }
        if (jid.endsWith('@s.whatsapp.net')) {
          return `${bare}@c.us`;
        }
        return jid;
      },
      selfIdentity,
      loadLib: opts.loadLib ?? defaultLoadLib,
      recordMessage: jest.fn(),
      upsertContacts: jest.fn(),
      upsertChats: jest.fn(),
      contactCount: () => 0,
      extractEphemeralDuration: jest.fn(() => undefined),
      getOnHistoryMessages: () => msgs => captured.push(msgs),
    };
    return { history: new BaileysHistory(host), captured, selfIdentity, getSocket };
  }

  it('populates chatIdAlt on DMs and authorAlt on groups from explicit HistorySync lidPnMappings', async () => {
    const { history: h, captured } = historyForCapture({
      lidToPhone: {
        '999888777666@lid': '628111000111@c.us',
        '555444333222@lid': '628222000222@c.us',
      },
    });

    const messages = [
      // Real HistorySync MessageKey has no remoteJidAlt or participantAlt fields.
      {
        key: { id: 'H-DM-LID', remoteJid: '999888777666@lid', fromMe: false },
        messageTimestamp: 1_700_000_001,
        message: { conversation: 'dm from lid' },
      },
      {
        key: { id: 'H-DM-PN', remoteJid: '628111000111@s.whatsapp.net', fromMe: true },
        messageTimestamp: 1_700_000_002,
        message: { conversation: 'dm from pn' },
      },
      {
        key: {
          id: 'H-GRP',
          remoteJid: '120363000000000000@g.us',
          participant: '555444333222@lid',
          fromMe: false,
        },
        messageTimestamp: 1_700_000_003,
        message: { conversation: 'group msg' },
      },
      // Ambiguous phone mapped to two different LIDs must not guess.
      {
        key: { id: 'H-AMBIG', remoteJid: '628333000333@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1_700_000_004,
        message: { conversation: 'ambiguous' },
      },
    ] as unknown as WAMessage[];

    await h.captureHistoryMessages(messages, [
      { lid: '999888777666@lid', pn: '628111000111@s.whatsapp.net' },
      { lid: '555444333222@lid', pn: '628222000222@s.whatsapp.net' },
      { lid: '111111111111@lid', pn: '628333000333@s.whatsapp.net' },
      { lid: '222222222222@lid', pn: '628333000333@s.whatsapp.net' },
    ]);

    expect(captured).toHaveLength(1);
    const [dmLid, dmPn, grp, ambig] = captured[0];
    expect(dmLid.chatId).toBe('628111000111@c.us');
    expect(dmLid.chatIdAlt).toBe('999888777666@lid');
    expect(dmPn.chatId).toBe('628111000111@c.us');
    expect(dmPn.chatIdAlt).toBe('999888777666@lid');
    expect(grp.chatIdAlt).toBeUndefined();
    expect(grp.author).toBe('628222000222@c.us');
    expect(grp.authorAlt).toBe('555444333222@lid');
    expect(ambig.chatIdAlt).toBeUndefined();
  });

  it('preserves quotedMessage with identity-aware fromMe on history backfill for both self phone JID and self LID', async () => {
    const { history: h, captured } = historyForCapture({
      selfJid: '628000000000:1@s.whatsapp.net',
      selfLid: '777666555444:2@lid',
    });

    const messages = [
      {
        key: { id: 'H-Q-PHONE', remoteJid: '628111000111@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1_700_000_010,
        message: {
          extendedTextMessage: {
            text: 'reply to self phone',
            contextInfo: {
              stanzaId: 'ORIG-1',
              participant: '628000000000@s.whatsapp.net',
              quotedMessage: { conversation: 'my phone msg' },
            },
          },
        },
      },
      {
        key: { id: 'H-Q-LID', remoteJid: '628111000111@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1_700_000_011,
        message: {
          extendedTextMessage: {
            text: 'reply to self lid',
            contextInfo: {
              stanzaId: 'ORIG-2',
              participant: '777666555444:9@lid',
              quotedMessage: { conversation: 'my lid msg' },
            },
          },
        },
      },
      {
        key: { id: 'H-Q-PEER', remoteJid: '628111000111@s.whatsapp.net', fromMe: true },
        messageTimestamp: 1_700_000_012,
        message: {
          extendedTextMessage: {
            text: 'reply to peer',
            contextInfo: {
              stanzaId: 'ORIG-3',
              participant: '628111000111@s.whatsapp.net',
              quotedMessage: { conversation: 'peer msg' },
              isForwarded: true,
              forwardingScore: 2,
            },
          },
        },
      },
    ] as unknown as WAMessage[];

    await h.captureHistoryMessages(messages);

    expect(captured).toHaveLength(1);
    const [qPhone, qLid, qPeer] = captured[0];
    expect(qPhone.quotedMessage).toEqual({ id: 'ORIG-1', body: 'my phone msg', fromMe: true });
    expect(qLid.quotedMessage).toEqual({ id: 'ORIG-2', body: 'my lid msg', fromMe: true });
    expect(qPeer.quotedMessage).toEqual({ id: 'ORIG-3', body: 'peer msg', fromMe: false });
    expect(qPeer.isForwarded).toBe(true);
    expect(qPeer.forwardingScore).toBe(2);
  });

  it('snapshots mappings before awaiting loadLib so overlapping chunks with rebound LIDs never publish a phone as another phone alias', async () => {
    const lidToPhone: Record<string, string> = {
      '999888777666@lid': '628111000111@c.us',
    };
    const fakeLib = {
      normalizeMessageContent: (m: unknown) => m,
      getContentType: (m: Record<string, unknown>) => Object.keys(m)[0],
    } as unknown as Awaited<ReturnType<BaileysHistoryHost['loadLib']>>;
    let releaseFirstChunk!: () => void;
    let loadCalls = 0;
    const { history: h, captured } = historyForCapture({
      lidToPhone,
      loadLib: () => {
        loadCalls += 1;
        if (loadCalls === 1) {
          return new Promise(resolve => {
            releaseFirstChunk = () => resolve(fakeLib);
          });
        }
        return Promise.resolve(fakeLib);
      },
    });

    const chunk1 = [
      {
        key: { id: 'H-OVERLAP-1', remoteJid: '999888777666@lid', fromMe: false },
        messageTimestamp: 1_700_000_020,
        message: { conversation: 'chunk 1' },
      },
    ] as unknown as WAMessage[];
    const chunk2 = [
      {
        key: { id: 'H-OVERLAP-2', remoteJid: '999888777666@lid', fromMe: false },
        messageTimestamp: 1_700_000_021,
        message: { conversation: 'chunk 2' },
      },
    ] as unknown as WAMessage[];

    // Chunk 1 starts while 999888777666@lid -> 628111000111@c.us and pauses at loadLib().
    const p1 = h.captureHistoryMessages(chunk1, [{ lid: '999888777666@lid', pn: '628111000111@s.whatsapp.net' }]);
    // Before chunk 1 resumes, chunk 2 rebinds the same LID in mutable session state to a second phone.
    lidToPhone['999888777666@lid'] = '628222000222@c.us';
    await h.captureHistoryMessages(chunk2, [{ lid: '999888777666@lid', pn: '628222000222@s.whatsapp.net' }]);
    releaseFirstChunk();
    await p1;

    const all = captured.flat();
    const m1 = all.find(m => m.id === 'H-OVERLAP-1');
    const m2 = all.find(m => m.id === 'H-OVERLAP-2');
    expect(m1?.chatId).toBe('628111000111@c.us');
    expect(m1?.chatIdAlt).toBe('999888777666@lid');
    expect(m2?.chatId).toBe('628222000222@c.us');
    expect(m2?.chatIdAlt).toBe('999888777666@lid');
    // Neither row may ever publish a phone number as another phone number's alias.
    for (const m of [m1, m2]) {
      expect(m?.chatIdAlt?.endsWith('@c.us')).not.toBe(true);
    }
  });

  it('preserves quotedMessage with fromMe on contact-reply backfill (ContactMessage)', async () => {
    const { history: h, captured } = historyForCapture({
      selfJid: '628000000000@c.us',
      selfLid: '777666555444:2@lid',
    });

    const messages = [
      {
        key: { id: 'H-CONTACT-REPLY', remoteJid: '628111000111@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1_700_000_030,
        message: {
          contactMessage: {
            displayName: 'Alice',
            vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Alice\nEND:VCARD',
            contextInfo: {
              stanzaId: 'ORIG-CONTACT-1',
              participant: '628000000000@s.whatsapp.net',
              quotedMessage: { conversation: 'share Alice card' },
            },
          },
        },
      },
    ] as unknown as WAMessage[];

    await h.captureHistoryMessages(messages);

    expect(captured).toHaveLength(1);
    const [contactReply] = captured[0];
    expect(contactReply.type).toBe('contact');
    expect(contactReply.quotedMessage).toEqual({
      id: 'ORIG-CONTACT-1',
      body: 'share Alice card',
      fromMe: true,
    });
  });

  it('snapshots selfIdentity once per batch without touching the throwing getSocket getter', async () => {
    const { history: h, selfIdentity, getSocket } = historyForCapture();
    const messages = [
      {
        key: { id: 'H-BATCH-1', remoteJid: '628111000111@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1_700_000_040,
        message: { conversation: 'one' },
      },
      {
        key: { id: 'H-BATCH-2', remoteJid: '628111000111@s.whatsapp.net', fromMe: true },
        messageTimestamp: 1_700_000_041,
        message: { conversation: 'two' },
      },
      {
        key: { id: 'H-BATCH-3', remoteJid: '628111000111@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1_700_000_042,
        message: { conversation: 'three' },
      },
    ] as unknown as WAMessage[];

    await h.captureHistoryMessages(messages);

    expect(selfIdentity).toHaveBeenCalledTimes(1);
    expect(getSocket).not.toHaveBeenCalled();
  });
});
