import { buildMessageMetadata, storableWaMessageId, MEDIA_MESSAGE_TYPES } from './message-row.mapper';
import type { IncomingMessage, MessageType } from '../../engine/interfaces/whatsapp-engine.interface';

const msg = (over: Partial<IncomingMessage> = {}): IncomingMessage => ({ type: 'chat', ...over }) as IncomingMessage;

describe('buildMessageMetadata', () => {
  it('returns undefined when there is nothing to store (the column is nullable)', () => {
    expect(buildMessageMetadata(msg())).toBeUndefined();
  });

  it('stores the engine-supplied media as-is', () => {
    const media = { mimetype: 'image/png', data: 'x' };

    expect(buildMessageMetadata(msg({ type: 'image', media }))).toEqual({ media });
  });

  it('stores a quoted message', () => {
    const quotedMessage = { id: 'q1' };

    expect(buildMessageMetadata(msg({ quotedMessage } as Partial<IncomingMessage>))).toEqual({ quotedMessage });
  });

  it('preserves quotedMessage.fromMe in stored metadata when present', () => {
    expect(buildMessageMetadata(msg({ quotedMessage: { id: 'q1', body: 'mine', fromMe: true } }))).toEqual({
      quotedMessage: { id: 'q1', body: 'mine', fromMe: true },
    });
    expect(buildMessageMetadata(msg({ quotedMessage: { id: 'q2', body: 'theirs', fromMe: false } }))).toEqual({
      quotedMessage: { id: 'q2', body: 'theirs', fromMe: false },
    });
  });

  it('stores call metadata', () => {
    const call = { video: false, missed: false };

    expect(buildMessageMetadata(msg({ call }))).toEqual({ call });
  });

  it('stores prompt buttons', () => {
    const buttons = [
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ];

    expect(buildMessageMetadata(msg({ buttons }))).toEqual({ buttons });
  });

  it('ignores an empty buttons array', () => {
    expect(buildMessageMetadata(msg({ buttons: [] }))).toBeUndefined();
  });

  it('stores isForwarded and positive forwardingScore in metadata', () => {
    expect(buildMessageMetadata(msg({ isForwarded: true, forwardingScore: 5 }))).toEqual({
      isForwarded: true,
      forwardingScore: 5,
    });
  });

  it('stores isForwarded on history-backfilled forwarded voice notes alongside omitted media', () => {
    expect(buildMessageMetadata(msg({ type: 'voice', isForwarded: true, forwardingScore: 2 }), true)).toEqual({
      media: { mimetype: '', omitted: true },
      isForwarded: true,
      forwardingScore: 2,
    });
  });

  it('omits isForwarded and forwardingScore when not forwarded', () => {
    expect(buildMessageMetadata(msg({ isForwarded: false, forwardingScore: 0 }))).toBeUndefined();
    expect(buildMessageMetadata(msg({ isForwarded: true, forwardingScore: 0 }))).toEqual({ isForwarded: true });
  });

  it('stores chatIdAlt and authorAlt in metadata when present', () => {
    expect(buildMessageMetadata(msg({ chatIdAlt: '999888777666@lid' }))).toEqual({
      chatIdAlt: '999888777666@lid',
    });
    expect(buildMessageMetadata(msg({ authorAlt: '555444333222@lid' }))).toEqual({
      authorAlt: '555444333222@lid',
    });
    expect(buildMessageMetadata(msg({ chatIdAlt: '999888777666@lid', authorAlt: '555444333222@lid' }))).toEqual({
      chatIdAlt: '999888777666@lid',
      authorAlt: '555444333222@lid',
    });
  });

  it('stores every present field together', () => {
    const built = buildMessageMetadata(
      msg({
        type: 'image',
        media: { mimetype: 'image/png' },
        quotedMessage: { id: 'q' },
        call: { video: false, missed: false },
        buttons: [{ id: 'ok', text: 'OK' }],
      } as Partial<IncomingMessage>),
    );

    expect(Object.keys(built!).sort()).toEqual(['buttons', 'call', 'media', 'quotedMessage']);
  });

  describe('omitted-media synthesis', () => {
    // The history backfill arrives without the payload; without a marker the row renders as an empty
    // bubble and drops out of the by-type stats.
    it.each([...MEDIA_MESSAGE_TYPES])('synthesizes a placeholder for a media-typed %s when asked', type => {
      expect(buildMessageMetadata(msg({ type: type as MessageType }), true)).toEqual({
        media: { mimetype: '', omitted: true },
      });
    });

    it('does NOT synthesize for the live inbound path, where absent media means no media', () => {
      // This is the one deliberate difference between the three persist paths.
      expect(buildMessageMetadata(msg({ type: 'image' }))).toBeUndefined();
    });

    it('does not synthesize for a non-media type', () => {
      expect(buildMessageMetadata(msg({ type: 'chat' as MessageType }), true)).toBeUndefined();
    });

    it('prefers real media over the placeholder', () => {
      const media = { mimetype: 'image/png' };

      expect(buildMessageMetadata(msg({ type: 'image', media }), true)).toEqual({ media });
    });

    it('returns a fresh placeholder each time, so callers cannot mutate a shared object', () => {
      const a = buildMessageMetadata(msg({ type: 'image' }), true)!;
      const b = buildMessageMetadata(msg({ type: 'image' }), true)!;

      expect(a.media).not.toBe(b.media);
    });
  });
});

describe('storableWaMessageId', () => {
  it('passes a real id through', () => {
    expect(storableWaMessageId('wa-1')).toBe('wa-1');
  });

  it('maps the empty sentinel to undefined so the row stores NULL', () => {
    // `''` would collide the second unreadable-id message on the (sessionId, waMessageId) unique
    // index and lose the row; NULL is what that index exempts.
    expect(storableWaMessageId('')).toBeUndefined();
  });

  it('maps undefined to undefined', () => {
    expect(storableWaMessageId(undefined)).toBeUndefined();
  });
});
