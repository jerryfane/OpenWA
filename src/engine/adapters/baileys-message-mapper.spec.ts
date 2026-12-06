import {
  BaileysContextContent,
  BaileysIncomingFields,
  baileysChatJid,
  buildIncomingMessageFromBaileys,
  extractBaileysBody,
  extractBaileysButtonReply,
  extractBaileysButtons,
  extractBaileysClickableButtons,
  resolveBaileysButtonClick,
  toBaileysButtonClickContent,
  BUTTONS_MAX_ENTRIES,
  BUTTON_TEXT_MAX_LENGTH,
  extractBaileysCommerce,
  extractBaileysContext,
  extractBaileysHistoryContext,
  isBaileysCatalogShare,
  mapBaileysMessageType,
  mapBaileysStatus,
  setBaileysText,
} from './baileys-message-mapper';

describe('mapBaileysMessageType (baileys content-type -> neutral MessageType)', () => {
  it.each([
    ['conversation', false, 'text'],
    ['extendedTextMessage', false, 'text'],
    ['imageMessage', false, 'image'],
    ['videoMessage', false, 'video'],
    // A round video note is a VideoMessage under its own key.
    ['ptvMessage', false, 'video'],
    ['audioMessage', false, 'audio'],
    ['audioMessage', true, 'voice'],
    ['documentMessage', false, 'document'],
    ['stickerMessage', false, 'sticker'],
    ['locationMessage', false, 'location'],
    ['contactMessage', false, 'contact'],
    // WhatsApp Business interactive shapes carry their display text (e.g. OTP codes) and are flattened
    // to `text` so consumers render them and read the body over the standard API (#562).
    ['interactiveMessage', false, 'text'],
    ['buttonsMessage', false, 'text'],
    ['templateMessage', false, 'text'],
    ['interactiveResponseMessage', false, 'text'],
    ['buttonsResponseMessage', false, 'text'],
    ['templateButtonReplyMessage', false, 'text'],
    ['listResponseMessage', false, 'text'],
    ['listMessage', false, 'text'],
    // Meta masks high-security business messages (enterprise OTPs) on linked/companion devices,
    // delivering a bodyless `placeholderMessage` (PlaceholderType MASK_LINKED_DEVICES). Surface it as
    // its own `masked` type so it is distinguishable from a genuinely unparseable message (#574).
    ['placeholderMessage', false, 'masked'],
    [undefined, false, 'unknown'],
    // Native polls surface as their own `poll` type (WhatsApp bumps the content key across versions).
    ['pollCreationMessage', false, 'poll'],
    ['pollCreationMessageV2', false, 'poll'],
    ['pollCreationMessageV3', false, 'poll'],
    // Regression trap: calls arrive via the `call` socket event, never as a message content type,
    // so any call-ish token must stay 'unknown' (no accidental mapping).
    ['callLogMessage', false, 'unknown'],
    // WhatsApp Business commerce shapes carry ids the commerce APIs need, so they get their own
    // types instead of collapsing to a bodyless `unknown`.
    ['orderMessage', false, 'order'],
    ['productMessage', false, 'product'],
  ])('maps %s (ptt=%s) -> %s', (raw, ptt, expected) => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    expect(mapBaileysMessageType(raw as string | undefined, ptt as boolean)).toBe(expected);
  });
});

describe('mapBaileysStatus (proto WAMessageStatus -> neutral DeliveryStatus)', () => {
  it.each([
    [0, 'failed'],
    [1, 'pending'],
    [2, 'sent'],
    [3, 'delivered'],
    [4, 'read'],
    [5, 'read'], // PLAYED collapses to read, mirroring the wwjs adapter
  ])('maps status %s -> %s', (status, expected) => {
    expect(mapBaileysStatus(status)).toBe(expected);
  });

  it('returns null for an unknown/absent status so the adapter skips the ack', () => {
    expect(mapBaileysStatus(undefined)).toBeNull();
    expect(mapBaileysStatus(99)).toBeNull();
  });
});

describe('extractBaileysBody (inbound text/caption + interactive shapes)', () => {
  it('returns plain conversation text', () => {
    expect(extractBaileysBody({ conversation: 'hi' })).toBe('hi');
  });

  it('falls back to extendedTextMessage text', () => {
    expect(extractBaileysBody({ extendedTextMessage: { text: 'hey' } })).toBe('hey');
  });

  it('falls back to a media caption', () => {
    expect(extractBaileysBody({ imageMessage: { caption: 'pic' } })).toBe('pic');
    expect(extractBaileysBody({ videoMessage: { caption: 'clip' } })).toBe('clip');
    expect(extractBaileysBody({ documentMessage: { caption: 'doc' } })).toBe('doc');
  });

  // #562: business interactive messages (OTP/verification codes) were dropped as empty body.
  it('extracts interactiveMessage body text', () => {
    expect(extractBaileysBody({ interactiveMessage: { body: { text: 'Your code is 123456' } } })).toBe(
      'Your code is 123456',
    );
  });

  it('extracts buttonsMessage contentText', () => {
    expect(extractBaileysBody({ buttonsMessage: { contentText: 'Verification: 987654' } })).toBe(
      'Verification: 987654',
    );
  });

  it('extracts templateMessage hydrated content text (both field aliases)', () => {
    expect(extractBaileysBody({ templateMessage: { hydratedTemplate: { hydratedContentText: 'OTP 4242' } } })).toBe(
      'OTP 4242',
    );
    expect(
      extractBaileysBody({ templateMessage: { hydratedFourRowTemplate: { hydratedContentText: 'OTP 1111' } } }),
    ).toBe('OTP 1111');
  });

  it('extracts interactiveResponseMessage body text', () => {
    expect(extractBaileysBody({ interactiveResponseMessage: { body: { text: 'Selected: Yes' } } })).toBe(
      'Selected: Yes',
    );
  });

  it('prefers plain text over an interactive fallback when both are present', () => {
    expect(extractBaileysBody({ conversation: 'plain', interactiveMessage: { body: { text: 'ignored' } } })).toBe(
      'plain',
    );
  });

  it('returns empty string when no extractable text is present', () => {
    expect(extractBaileysBody({})).toBe('');
    expect(extractBaileysBody({ interactiveMessage: {} })).toBe('');
    expect(extractBaileysBody({ templateMessage: {} })).toBe('');
  });

  it('extracts a single shared contact card as its raw vCard', () => {
    const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:Alice\nEND:VCARD';
    expect(extractBaileysBody({ contactMessage: { vcard } })).toBe(vcard);
  });

  it('joins multiple shared contact cards, one vCard per line, in order', () => {
    const alice = 'BEGIN:VCARD\nFN:Alice\nEND:VCARD';
    const bob = 'BEGIN:VCARD\nFN:Bob\nEND:VCARD';
    expect(extractBaileysBody({ contactsArrayMessage: { contacts: [{ vcard: alice }, { vcard: bob }] } })).toBe(
      `${alice}\n${bob}`,
    );
  });

  it('skips a contactsArrayMessage entry with no vCard rather than injecting an empty line', () => {
    const alice = 'BEGIN:VCARD\nFN:Alice\nEND:VCARD';
    expect(extractBaileysBody({ contactsArrayMessage: { contacts: [{ vcard: alice }, { vcard: null }] } })).toBe(alice);
  });

  it('falls through to empty string for an empty contactsArrayMessage', () => {
    expect(extractBaileysBody({ contactsArrayMessage: { contacts: [] } })).toBe('');
  });

  it('prefers plain text over a contact card when somehow both are present', () => {
    expect(extractBaileysBody({ conversation: 'plain', contactMessage: { vcard: 'ignored' } })).toBe('plain');
  });

  it('extracts an inbound poll question across the wire content-key variants', () => {
    expect(extractBaileysBody({ pollCreationMessage: { name: 'Lunch order?' } })).toBe('Lunch order?');
    expect(extractBaileysBody({ pollCreationMessageV2: { name: 'Team offsite?' } })).toBe('Team offsite?');
    expect(extractBaileysBody({ pollCreationMessageV3: { name: 'Standup time?' } })).toBe('Standup time?');
  });

  it('returns empty for a poll with no name rather than falling through to other sources', () => {
    expect(extractBaileysBody({ pollCreationMessage: {} })).toBe('');
    expect(extractBaileysBody({ pollCreationMessage: { name: null } })).toBe('');
  });

  it('extracts a shared event display name', () => {
    expect(extractBaileysBody({ eventMessage: { name: 'Release party' } })).toBe('Release party');
  });

  it('extracts which business button label the user tapped', () => {
    expect(extractBaileysBody({ buttonsResponseMessage: { selectedDisplayText: 'Yes, notify me' } })).toBe(
      'Yes, notify me',
    );
    expect(extractBaileysBody({ templateButtonReplyMessage: { selectedDisplayText: 'Track order' } })).toBe(
      'Track order',
    );
  });

  it('extracts a list-row title the user selected', () => {
    expect(extractBaileysBody({ listResponseMessage: { title: 'Express shipping' } })).toBe('Express shipping');
  });
});

describe('setBaileysText (an edit written back where extractBaileysBody reads it)', () => {
  it.each([
    ['a plain text', { conversation: 'before' }],
    ['an extended text', { extendedTextMessage: { text: 'before', matchedText: 'https://example.com' } }],
    ['a photo caption', { imageMessage: { caption: 'before', url: 'https://mmg.example/x' } }],
    ['a video caption', { videoMessage: { caption: 'before' } }],
    ['a document caption', { documentMessage: { caption: 'before', fileName: 'a.pdf' } }],
  ])('rewrites %s and keeps the rest of the content', (_kind, content) => {
    const copy = structuredClone(content);
    expect(setBaileysText(copy, 'after')).toBe(true);
    expect(extractBaileysBody(copy)).toBe('after');
    // Only the text slot moved: the same object with the new text is what remains.
    expect(setBaileysText(copy, 'before')).toBe(true);
    expect(copy).toEqual(content);
  });

  it('changes nothing on content with no text slot', () => {
    const content = { locationMessage: { degreesLatitude: 1 } } as Record<string, unknown>;
    expect(setBaileysText(content, 'after')).toBe(false);
    expect(content).toEqual({ locationMessage: { degreesLatitude: 1 } });
  });
});

describe('extractBaileysContext (quoted body shares the live body extractor)', () => {
  const quoted = (quotedMessage: object) =>
    extractBaileysContext({
      imageMessage: { contextInfo: { stanzaId: 'wamid.original', quotedMessage } },
    }).quotedMessage;

  it('carries a quoted contact card as its vCard', () => {
    const vcard = 'BEGIN:VCARD\nFN:Alice\nEND:VCARD';
    expect(quoted({ contactMessage: { vcard } })).toEqual({ id: 'wamid.original', body: vcard });
  });

  it('carries a quoted poll question', () => {
    expect(quoted({ pollCreationMessage: { name: 'Lunch order?' } })?.body).toBe('Lunch order?');
  });

  it('still carries captions and plain text from the classic sources', () => {
    expect(quoted({ imageMessage: { caption: 'pic' } })?.body).toBe('pic');
    expect(quoted({ conversation: 'the original' })?.body).toBe('the original');
    expect(quoted({ stickerMessage: {} })?.body).toBe('');
  });

  it('reads the quote, timer and mentions off a video note', () => {
    expect(
      extractBaileysContext({
        ptvMessage: {
          contextInfo: {
            stanzaId: 'wamid.original',
            quotedMessage: { conversation: 'the original' },
            expiration: 86400,
            mentionedJid: ['628222@s.whatsapp.net'],
          },
        },
      }),
    ).toMatchObject({
      quotedMessage: { id: 'wamid.original', body: 'the original' },
      ephemeralDuration: 86400,
      mentionedJids: ['628222@s.whatsapp.net'],
    });
  });

  it.each([
    'productMessage',
    'contactMessage',
    'contactsArrayMessage',
    'pollCreationMessageV3',
    'liveLocationMessage',
    'orderMessage',
    'eventMessage',
  ])('reads the disappearing-messages timer off a %s', type => {
    const content = { [type]: { contextInfo: { expiration: 86400 } } } as BaileysContextContent;
    expect(extractBaileysContext(content).ephemeralDuration).toBe(86400);
  });

  it('reads no timer when no content node carries one', () => {
    expect(extractBaileysContext({ conversation: 'hi' } as BaileysContextContent).ephemeralDuration).toBeUndefined();
  });

  it('carries a quote from a button-reply contextInfo', () => {
    expect(
      extractBaileysContext({
        buttonsResponseMessage: {
          contextInfo: { stanzaId: 'wamid.prompt', quotedMessage: { conversation: 'Pick one' } },
        },
      }).quotedMessage,
    ).toEqual({ id: 'wamid.prompt', body: 'Pick one' });
  });

  describe('quotedMessage.fromMe', () => {
    const selfIds = { jid: '628111000111@s.whatsapp.net', lid: '999888777666@lid' };
    const quoteWithParticipant = (participant?: string, ids: { jid?: string; lid?: string } = selfIds) =>
      extractBaileysContext(
        {
          extendedTextMessage: {
            contextInfo: {
              stanzaId: 'wamid.q1',
              participant,
              quotedMessage: { conversation: 'hi' },
            },
          },
        },
        ids,
      ).quotedMessage;

    it('sets fromMe true when participant matches own phone JID', () => {
      expect(quoteWithParticipant('628111000111@s.whatsapp.net')).toEqual({
        id: 'wamid.q1',
        body: 'hi',
        fromMe: true,
      });
    });

    it('sets fromMe true when participant matches own LID', () => {
      expect(quoteWithParticipant('999888777666@lid')).toEqual({
        id: 'wamid.q1',
        body: 'hi',
        fromMe: true,
      });
    });

    it('matches across multi-device suffixes on both phone JID and LID', () => {
      expect(
        quoteWithParticipant('628111000111:12@s.whatsapp.net', {
          jid: '628111000111:0@s.whatsapp.net',
          lid: '999888777666:4@lid',
        })?.fromMe,
      ).toBe(true);
      expect(
        quoteWithParticipant('999888777666:9@lid', {
          jid: '628111000111:0@s.whatsapp.net',
          lid: '999888777666:4@lid',
        })?.fromMe,
      ).toBe(true);
    });

    it('sets fromMe false when participant is someone else (phone or LID)', () => {
      expect(quoteWithParticipant('628999999999@s.whatsapp.net')?.fromMe).toBe(false);
      expect(quoteWithParticipant('111222333444@lid')?.fromMe).toBe(false);
    });

    it('omits fromMe when participant is absent', () => {
      const q = quoteWithParticipant(undefined);
      expect(q).toEqual({ id: 'wamid.q1', body: 'hi' });
      expect('fromMe' in q!).toBe(false);
    });

    it('omits fromMe when own LID is unknown and participant is a LID', () => {
      const q = quoteWithParticipant('111222333444@lid', { jid: '628111000111@s.whatsapp.net' });
      expect(q).toEqual({ id: 'wamid.q1', body: 'hi' });
      expect('fromMe' in q!).toBe(false);
    });
  });

  it('extracts isForwarded and forwardingScore from a forwarded voice note (audioMessage)', () => {
    const ctx = extractBaileysContext({
      audioMessage: {
        contextInfo: { isForwarded: true, forwardingScore: 5 },
      },
    });
    expect(ctx.isForwarded).toBe(true);
    expect(ctx.forwardingScore).toBe(5);
  });

  it('sets isForwarded without forwardingScore when score is 0 or absent', () => {
    const ctx = extractBaileysContext({
      extendedTextMessage: {
        contextInfo: { isForwarded: true, forwardingScore: 0 },
      },
    });
    expect(ctx.isForwarded).toBe(true);
    expect(ctx.forwardingScore).toBeUndefined();
  });

  it('omits forwarding fields when not forwarded', () => {
    const ctx = extractBaileysContext({
      audioMessage: {
        contextInfo: { isForwarded: false, forwardingScore: 0 },
      },
    });
    expect(ctx.isForwarded).toBeUndefined();
    expect(ctx.forwardingScore).toBeUndefined();
  });

  it('extracts forwarding metadata from fallback content carriers like contactMessage', () => {
    const ctx = extractBaileysContext({
      contactMessage: { contextInfo: { isForwarded: true, forwardingScore: 1 } },
    });
    expect(ctx.isForwarded).toBe(true);
    expect(ctx.forwardingScore).toBe(1);
  });
});

describe('buildIncomingMessageFromBaileys', () => {
  const base: BaileysIncomingFields = {
    id: 'MSG1',
    remoteJid: '628111@s.whatsapp.net',
    fromMe: false,
    body: 'hi',
    contentType: 'conversation',
    timestamp: 1700000000,
    selfJid: '628999@s.whatsapp.net',
  };

  it('maps a 1:1 inbound message to the neutral shape (chatId, type, non-group)', () => {
    const r = buildIncomingMessageFromBaileys(base);
    expect(r.id).toBe('MSG1');
    expect(r.chatId).toBe('628111@s.whatsapp.net');
    expect(r.from).toBe('628111@s.whatsapp.net');
    expect(r.to).toBe('628999@s.whatsapp.net');
    expect(r.type).toBe('text');
    expect(r.isGroup).toBe(false);
    expect(r.fromMe).toBe(false);
  });

  it('stamps kind from the chat JID', () => {
    expect(buildIncomingMessageFromBaileys({ ...base, remoteJid: 'abc@newsletter' }).kind).toBe('channel');
  });

  it('inverts from/to for an outgoing (fromMe) message', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, fromMe: true });
    expect(r.from).toBe('628999@s.whatsapp.net'); // self
    expect(r.to).toBe('628111@s.whatsapp.net'); // chat
  });

  it('applies the supplied normalizer to from/to/chatId on a 1:1 message', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(base, normalize);
    expect(r.from).toBe('628111@c.us');
    expect(r.to).toBe('628999@c.us');
    expect(r.chatId).toBe('628111@c.us');
  });

  it('normalizes the group author and self while leaving the group JID intact', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, remoteJid: '123-456@g.us', participant: '628222@s.whatsapp.net' },
      normalize,
    );
    expect(r.from).toBe('123-456@g.us'); // group jid untouched by this normalizer
    expect(r.to).toBe('628999@c.us'); // self normalized
    expect(r.author).toBe('628222@c.us'); // participant normalized
  });

  it('sets author to the participant for a group message and flags isGroup', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: '123-456@g.us',
      participant: '628222@s.whatsapp.net',
    });
    expect(r.isGroup).toBe(true);
    expect(r.author).toBe('628222@s.whatsapp.net');
    expect(r.chatId).toBe('123-456@g.us');
    expect(r.from).toBe('123-456@g.us'); // group inbound: from is the group JID (mirrors wwjs)
    expect(r.to).toBe('628999@s.whatsapp.net'); // recipient is self
  });

  it('flags an @lid 1:1 sender', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: '111@lid' });
    expect(r.isLidSender).toBe(true);
  });

  it('flags an @lid group participant via participant, not the group JID', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: '123-456@g.us',
      participant: '222@lid',
    });
    expect(r.isLidSender).toBe(true);
  });

  it('flags a status broadcast', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: 'status@broadcast' });
    expect(r.isStatusBroadcast).toBe(true);
  });

  it('exposes the status poster from participant as author (status@broadcast is not a group)', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: 'status@broadcast',
      participant: '628111@s.whatsapp.net',
    });
    expect(r.isStatusBroadcast).toBe(true);
    expect(r.isGroup).toBe(false);
    // Without this, buildIncomingStatus can only resolve the poster to the status@broadcast
    // pseudo-JID itself and drops the status entirely.
    expect(r.author).toBe('628111@s.whatsapp.net');
  });

  it("files a received broadcast-list message under the sender's chat, as Baileys does", () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, remoteJid: '1700000000@broadcast', participant: '628222@s.whatsapp.net' },
      normalize,
    );
    expect(r.chatId).toBe('628222@c.us');
    expect(r.from).toBe('628222@c.us');
    expect(r.to).toBe('628999@c.us');
    expect(r.kind).toBe('individual');
    expect(r.isStatusBroadcast).toBe(false);
    expect(r.isGroup).toBe(false);
    expect(r.author).toBe('628222@c.us');
  });

  it('keeps the list as the chat for a received list message with no participant', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: '1700000000@broadcast' });
    expect(r.chatId).toBe('1700000000@broadcast');
    expect(r.kind).toBe('broadcast');
  });

  it('flags a lid sender of a received list message and files it under the lid', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: '1700000000@broadcast', participant: '222@lid' });
    expect(r.chatId).toBe('222@lid');
    expect(r.isLidSender).toBe(true);
  });

  it('baileysChatJid mirrors Baileys getChatId without throwing', () => {
    const list = '1700000000@broadcast';
    const sender = '628222@s.whatsapp.net';
    expect(baileysChatJid(list, sender, false)).toBe(sender);
    expect(baileysChatJid(list, sender, true)).toBe(list);
    expect(baileysChatJid(list, undefined, false)).toBe(list);
    expect(baileysChatJid('status@broadcast', sender, false)).toBe('status@broadcast');
    expect(baileysChatJid('120363@g.us', sender, false)).toBe('120363@g.us');
  });

  it('keeps the list as the chat for a broadcast-list message the account sent', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, remoteJid: '1700000000@broadcast', fromMe: true, participant: '628999@s.whatsapp.net' },
      normalize,
    );
    expect(r.chatId).toBe('1700000000@broadcast');
    expect(r.from).toBe('628999@c.us');
    expect(r.to).toBe('1700000000@broadcast');
    expect(r.author).toBe('628999@c.us');
  });

  it('converts extended-text status styling: backgroundArgb -> #RRGGBB, font passed through', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: 'status@broadcast',
      participant: '628111@s.whatsapp.net',
      backgroundArgb: 0xff25d366, // ARGB, alpha in the high byte
      font: 2,
    });
    expect(r.backgroundColor).toBe('#25d366');
    expect(r.font).toBe(2);
  });

  it('leaves styling undefined when the message carries none', () => {
    const r = buildIncomingMessageFromBaileys({ ...base });
    expect(r.backgroundColor).toBeUndefined();
    expect(r.font).toBeUndefined();
  });

  it('carries the push name onto contact when present', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, pushName: 'Alice' });
    expect(r.contact).toEqual({ pushName: 'Alice' });
  });

  it('maps ephemeralDuration when present on the fields', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, ephemeralDuration: 604800 });
    expect(r.ephemeralDuration).toBe(604800);
  });

  it('omits ephemeralDuration when absent from the fields', () => {
    expect(buildIncomingMessageFromBaileys(base).ephemeralDuration).toBeUndefined();
  });

  it('omits ephemeralDuration when ephemeralDuration is 0', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, ephemeralDuration: 0 });
    expect(r.ephemeralDuration).toBeUndefined();
  });

  it('maps mentionedIds, normalizing each JID, when present', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, mentionedJids: ['111@s.whatsapp.net', '222@s.whatsapp.net'] },
      normalize,
    );
    expect(r.mentionedIds).toEqual(['111@c.us', '222@c.us']);
  });

  it('omits mentionedIds when absent or empty', () => {
    expect(buildIncomingMessageFromBaileys(base).mentionedIds).toBeUndefined();
    expect(buildIncomingMessageFromBaileys({ ...base, mentionedJids: [] }).mentionedIds).toBeUndefined();
  });

  it('normalizes the catalog owner JID, so no commerce field escapes the @c.us convention', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      {
        ...base,
        contentType: 'productMessage',
        product: { productId: '2', title: 'Sample', businessOwnerJid: '100000000000@s.whatsapp.net' },
      },
      normalize,
    );
    expect(r.product).toEqual({ productId: '2', title: 'Sample', businessOwnerJid: '100000000000@c.us' });
  });

  it('carries the order through untouched, and types a catalog share as unknown', () => {
    expect(
      buildIncomingMessageFromBaileys({ ...base, contentType: 'orderMessage', order: { orderId: '1', token: 't' } })
        .order,
    ).toEqual({ orderId: '1', token: 't' });
    expect(buildIncomingMessageFromBaileys({ ...base, contentType: 'productMessage', isCatalogShare: true }).type).toBe(
      'unknown',
    );
  });

  it('carries a button reply and types the reply content as text', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'buttonsResponseMessage',
      body: 'Yes, notify me',
      button: { id: 'btn_yes', text: 'Yes, notify me' },
    });
    expect(r.type).toBe('text');
    expect(r.button).toEqual({ id: 'btn_yes', text: 'Yes, notify me' });
  });

  it('fills body from the button label when the content body is empty', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'interactiveResponseMessage',
      body: '',
      button: { id: 'qr_1', text: 'Confirm' },
    });
    expect(r.body).toBe('Confirm');
    expect(r.button).toEqual({ id: 'qr_1', text: 'Confirm' });
  });

  it('carries prompt buttons on an inbound business message', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'buttonsMessage',
      body: 'Já é nosso cliente?',
      buttons: [
        { id: 'yes', text: 'Sim' },
        { id: 'no', text: 'Não' },
      ],
    });
    expect(r.type).toBe('text');
    expect(r.buttons).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
  });

  it('maps a forwarded voice note (ptt audio) with isForwarded and forwardingScore', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'audioMessage',
      isPtt: true,
      body: '',
      isForwarded: true,
      forwardingScore: 4,
    });
    expect(r.type).toBe('voice');
    expect(r.isForwarded).toBe(true);
    expect(r.forwardingScore).toBe(4);
  });

  it('omits isForwarded and forwardingScore when not forwarded (never emits isForwarded: false)', () => {
    const plain = buildIncomingMessageFromBaileys(base);
    expect('isForwarded' in plain).toBe(false);
    expect('forwardingScore' in plain).toBe(false);

    const explicitFalse = buildIncomingMessageFromBaileys({
      ...base,
      isForwarded: false,
      forwardingScore: 0,
    });
    expect('isForwarded' in explicitFalse).toBe(false);
    expect('forwardingScore' in explicitFalse).toBe(false);
  });
});

describe('extractBaileysButtonReply (button / list / native-flow ids)', () => {
  it('extracts a classic buttonsResponseMessage id and label', () => {
    expect(
      extractBaileysButtonReply(
        {
          buttonsResponseMessage: { selectedButtonId: 'btn_yes', selectedDisplayText: 'Yes, notify me' },
        },
        'buttonsResponseMessage',
      ),
    ).toEqual({ id: 'btn_yes', text: 'Yes, notify me' });
  });

  it('extracts a templateButtonReplyMessage id and label', () => {
    expect(
      extractBaileysButtonReply(
        {
          templateButtonReplyMessage: { selectedId: 'track', selectedDisplayText: 'Track order' },
        },
        'templateButtonReplyMessage',
      ),
    ).toEqual({ id: 'track', text: 'Track order' });
  });

  it('extracts a listResponseMessage row id and title', () => {
    expect(
      extractBaileysButtonReply(
        {
          listResponseMessage: {
            title: 'Express shipping',
            singleSelectReply: { selectedRowId: 'ship_express' },
          },
        },
        'listResponseMessage',
      ),
    ).toEqual({ id: 'ship_express', text: 'Express shipping' });
  });

  it('extracts a native-flow interactiveResponseMessage id from paramsJson', () => {
    expect(
      extractBaileysButtonReply(
        {
          interactiveResponseMessage: {
            nativeFlowResponseMessage: {
              name: 'quick_reply',
              paramsJson: JSON.stringify({ id: 'qr_1', display_text: 'Confirm' }),
            },
          },
        },
        'interactiveResponseMessage',
      ),
    ).toEqual({ id: 'qr_1', text: 'Confirm' });
  });

  it('accepts button_id / displayText aliases in native-flow params', () => {
    expect(
      extractBaileysButtonReply(
        {
          interactiveResponseMessage: {
            nativeFlowResponseMessage: {
              paramsJson: JSON.stringify({ button_id: 'alt', displayText: 'OK' }),
            },
          },
        },
        'interactiveResponseMessage',
      ),
    ).toEqual({ id: 'alt', text: 'OK' });
  });

  it('yields nothing when the actionable id is missing or the JSON is malformed', () => {
    expect(
      extractBaileysButtonReply({ buttonsResponseMessage: { selectedDisplayText: 'Yes' } }, 'buttonsResponseMessage'),
    ).toBeUndefined();
    expect(
      extractBaileysButtonReply(
        { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{not-json' } } },
        'interactiveResponseMessage',
      ),
    ).toBeUndefined();
    expect(
      extractBaileysButtonReply(
        {
          interactiveResponseMessage: {
            nativeFlowResponseMessage: { paramsJson: JSON.stringify({ display_text: 'OK' }) },
          },
        },
        'interactiveResponseMessage',
      ),
    ).toBeUndefined();
    expect(extractBaileysButtonReply({}, 'conversation')).toBeUndefined();
  });
});

describe('extractBaileysButtons (prompt choices Sim/Não / list rows)', () => {
  it('extracts classic buttonsMessage choices', () => {
    expect(
      extractBaileysButtons(
        {
          buttonsMessage: {
            buttons: [
              { buttonId: 'yes', buttonText: { displayText: 'Sim' } },
              { buttonId: 'no', buttonText: { displayText: 'Não' } },
            ],
          },
        },
        'buttonsMessage',
      ),
    ).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
  });

  it('drops a native-flow CTA carried inside a classic buttonsMessage', () => {
    // The same envelope can hold both a reply button and a CTA that opens a URL or dials a number.
    // A CTA cannot be answered, so publishing it would offer a choice the click route must refuse.
    expect(
      extractBaileysButtons(
        {
          buttonsMessage: {
            buttons: [
              { buttonId: 'yes', buttonText: { displayText: 'Sim' } },
              {
                buttonId: 'docs',
                buttonText: { displayText: 'Open the docs' },
                nativeFlowInfo: { name: 'cta_url' },
              },
            ],
          },
        },
        'buttonsMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('keeps a native-flow quick reply carried inside a classic buttonsMessage', () => {
    expect(
      extractBaileysButtons(
        {
          buttonsMessage: {
            buttons: [
              {
                buttonId: 'yes',
                buttonText: { displayText: 'Sim' },
                nativeFlowInfo: { name: 'quick_reply' },
              },
            ],
          },
        },
        'buttonsMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('keeps one index namespace for a template that numbers only some of its buttons', () => {
    // selectedIndex goes back to the business bot verbatim. Falling back to the array position for
    // an unnumbered entry can hand the bot a number belonging to a different button, so an entry the
    // template did not number carries no index at all. It is still offered: the user can see and tap
    // it in WhatsApp, and the reply names it by id.
    const prompt = {
      templateMessage: {
        hydratedTemplate: {
          hydratedButtons: [
            { index: 5, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
            { quickReplyButton: { id: 'maybe', displayText: 'Talvez' } },
            { index: 7, quickReplyButton: { id: 'no', displayText: 'Não' } },
          ],
        },
      },
    };
    expect(extractBaileysButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'maybe', text: 'Talvez' },
      { id: 'no', text: 'Não' },
    ]);
    expect(extractBaileysClickableButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim', index: 5 },
      { id: 'maybe', text: 'Talvez', index: undefined },
      { id: 'no', text: 'Não', index: 7 },
    ]);
  });

  it('offers the quick replies of a template whose only numbered button is a CTA', () => {
    // The CTA is never offered, so its index was the only thing making the prompt look numbered.
    // Requiring an index of every entry emptied the whole prompt, which is how a visible Sim/Não
    // pair disappeared from buttons[] and was then refused by the click route.
    const prompt = {
      templateMessage: {
        hydratedTemplate: {
          hydratedButtons: [
            { index: 1, urlButton: { displayText: 'Open', url: 'https://example.com' } },
            { quickReplyButton: { id: 'yes', displayText: 'Sim' } },
            { quickReplyButton: { id: 'no', displayText: 'Não' } },
          ],
        },
      },
    };
    expect(extractBaileysButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
    expect(extractBaileysClickableButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim', index: undefined },
      { id: 'no', text: 'Não', index: undefined },
    ]);
  });

  it('numbers by array position when the template carries no indices at all', () => {
    // Asserted through the clickable list, which keeps the index; extractBaileysButtons projects it
    // away, so it cannot tell a correct position from any other number.
    expect(
      extractBaileysClickableButtons(
        {
          templateMessage: {
            hydratedTemplate: {
              hydratedButtons: [
                { quickReplyButton: { id: 'yes', displayText: 'Sim' } },
                { quickReplyButton: { id: 'no', displayText: 'Não' } },
              ],
            },
          },
        },
        'templateMessage',
      ),
    ).toEqual([
      { id: 'yes', text: 'Sim', index: 0 },
      { id: 'no', text: 'Não', index: 1 },
    ]);
  });

  it('extracts interactiveMessage native-flow quick replies', () => {
    expect(
      extractBaileysButtons(
        {
          interactiveMessage: {
            nativeFlowMessage: {
              buttons: [
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }) },
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'no', display_text: 'Não' }) },
              ],
            },
          },
        },
        'interactiveMessage',
      ),
    ).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
  });

  it('extracts listMessage rows as buttons', () => {
    expect(
      extractBaileysButtons(
        {
          listMessage: {
            sections: [
              {
                rows: [
                  { rowId: 'ship_express', title: 'Express' },
                  { rowId: 'ship_std', title: 'Standard' },
                ],
              },
            ],
          },
        },
        'listMessage',
      ),
    ).toEqual([
      { id: 'ship_express', text: 'Express' },
      { id: 'ship_std', text: 'Standard' },
    ]);
  });

  it('extracts templateMessage quick-replies and drops url/call CTAs', () => {
    expect(
      extractBaileysButtons(
        {
          templateMessage: {
            hydratedTemplate: {
              hydratedButtons: [
                { index: 1, urlButton: { url: 'https://pay.example', displayText: 'Pay now' } },
                { index: 2, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
                { index: 3, callButton: { phoneNumber: '+15551212', displayText: 'Call us' } },
              ],
            },
          },
        },
        'templateMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('drops native-flow CTA names so published buttons agree with the click allowlist', () => {
    expect(
      extractBaileysButtons(
        {
          interactiveMessage: {
            nativeFlowMessage: {
              buttons: [
                { name: 'cta_url', buttonParamsJson: JSON.stringify({ id: 'docs', display_text: 'Docs' }) },
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }) },
              ],
            },
          },
        },
        'interactiveMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('caps the number of choices and the length of each label', () => {
    const rows = Array.from({ length: BUTTONS_MAX_ENTRIES + 5 }, (_, i) => ({
      rowId: `row_${i}`,
      title: 'x'.repeat(BUTTON_TEXT_MAX_LENGTH + 10),
    }));
    const buttons = extractBaileysButtons({ listMessage: { sections: [{ rows }] } }, 'listMessage');
    expect(buttons).toHaveLength(BUTTONS_MAX_ENTRIES);
    expect(buttons![0].text).toHaveLength(BUTTON_TEXT_MAX_LENGTH);
    expect(buttons![0].id).toBe('row_0');
  });

  // A row id goes back to the business bot verbatim on a click, so an over-long one is dropped
  // rather than rewritten into an id the bot would not recognise; only the label is trimmed.
  it('drops a choice whose id is over the cap instead of truncating it', () => {
    const rows = [
      { rowId: 'r'.repeat(BUTTON_TEXT_MAX_LENGTH + 1), title: 'too long to send back' },
      { rowId: 'ok', title: 'fine' },
    ];
    const buttons = extractBaileysButtons({ listMessage: { sections: [{ rows }] } }, 'listMessage');
    expect(buttons).toEqual([{ id: 'ok', text: 'fine' }]);
  });

  it('yields nothing for a non-prompt content type', () => {
    expect(extractBaileysButtons({}, 'conversation')).toBeUndefined();
    expect(extractBaileysButtons({ buttonsMessage: { buttons: [] } }, 'buttonsMessage')).toBeUndefined();
  });
});

describe('resolveBaileysButtonClick (API click against a stored prompt)', () => {
  it('builds a plain buttonReply for a classic buttonsMessage prompt', () => {
    const result = resolveBaileysButtonClick(
      {
        buttonsMessage: {
          buttons: [
            { buttonId: 'yes', buttonText: { displayText: 'Sim' } },
            { buttonId: 'no', buttonText: { displayText: 'Não' } },
          ],
        },
      },
      'buttonsMessage',
      'yes',
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        id: 'yes',
        text: 'Sim',
        index: 0,
        content: {
          buttonReply: { displayText: 'Sim', id: 'yes', index: 0 },
          type: 'plain',
        },
      },
    });
  });

  it('answers a choice a numbered template left unnumbered with no selectedIndex', () => {
    // `selectedIndex` has explicit presence on the wire and Baileys drops an undefined field before
    // encoding, so the bot receives the id and the label and no number at all, which is honest.
    // Fabricating a position here could name a different button in the template's own numbering.
    const result = resolveBaileysButtonClick(
      {
        templateMessage: {
          hydratedTemplate: {
            hydratedButtons: [
              { index: 5, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
              { quickReplyButton: { id: 'maybe', displayText: 'Talvez' } },
            ],
          },
        },
      },
      'templateMessage',
      'maybe',
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        id: 'maybe',
        text: 'Talvez',
        index: undefined,
        content: {
          buttonReply: { displayText: 'Talvez', id: 'maybe', index: undefined },
          type: 'template',
        },
      },
    });
  });

  it('rejects an unknown buttonId and a non-prompt content type', () => {
    expect(
      resolveBaileysButtonClick(
        { buttonsMessage: { buttons: [{ buttonId: 'yes', buttonText: { displayText: 'Sim' } }] } },
        'buttonsMessage',
        'nope',
      ),
    ).toEqual({ ok: false, error: 'unknown_button' });
    expect(resolveBaileysButtonClick({}, 'conversation', 'yes')).toEqual({ ok: false, error: 'not_a_prompt' });
  });

  it('skips cta_url interactive buttons so only quick_reply is clickable', () => {
    const result = resolveBaileysButtonClick(
      {
        interactiveMessage: {
          nativeFlowMessage: {
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({ id: 'docs', display_text: 'Docs', url: 'https://x' }),
              },
              {
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }),
              },
            ],
          },
        },
      },
      'interactiveMessage',
      'yes',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.content).toEqual({
        buttonReply: { displayText: 'Sim', id: 'yes', index: 1 },
        type: 'template',
      });
    }
    expect(
      resolveBaileysButtonClick(
        {
          interactiveMessage: {
            nativeFlowMessage: {
              buttons: [
                {
                  name: 'cta_url',
                  buttonParamsJson: JSON.stringify({ id: 'docs', display_text: 'Docs', url: 'https://x' }),
                },
              ],
            },
          },
        },
        'interactiveMessage',
        'docs',
      ),
    ).toEqual({ ok: false, error: 'not_a_prompt' });
  });

  it('uses the hydrated template button index, not the filtered-list offset', () => {
    const result = resolveBaileysButtonClick(
      {
        templateMessage: {
          hydratedTemplate: {
            hydratedButtons: [
              { index: 1, urlButton: { url: 'https://pay.example', displayText: 'Pay now' } },
              { index: 2, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
            ],
          },
        },
      },
      'templateMessage',
      'yes',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.index).toBe(2);
      expect(result.payload.content).toEqual({
        buttonReply: { displayText: 'Sim', id: 'yes', index: 2 },
        type: 'template',
      });
    }
  });

  it('builds a listReply for a listMessage prompt', () => {
    const result = resolveBaileysButtonClick(
      {
        listMessage: {
          sections: [
            {
              rows: [
                { rowId: 'ship_express', title: 'Express' },
                { rowId: 'ship_std', title: 'Standard' },
              ],
            },
          ],
        },
      },
      'listMessage',
      'ship_std',
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        id: 'ship_std',
        text: 'Standard',
        index: 1,
        content: {
          listReply: {
            title: 'Standard',
            listType: 1,
            singleSelectReply: { selectedRowId: 'ship_std' },
          },
        },
      },
    });
  });

  it('disambiguates duplicate list row ids by the caller-supplied text', () => {
    const prompt = {
      listMessage: {
        sections: [{ rows: [{ rowId: 'same', title: 'Morning' }] }, { rows: [{ rowId: 'same', title: 'Evening' }] }],
      },
    };
    const evening = resolveBaileysButtonClick(prompt, 'listMessage', 'same', 'Evening');
    expect(evening.ok).toBe(true);
    if (evening.ok) {
      expect(evening.payload.text).toBe('Evening');
      expect(evening.payload.index).toBe(1);
    }
  });
});

describe('toBaileysButtonClickContent', () => {
  it('uses the plain buttonReply helper for buttonsMessage', () => {
    expect(toBaileysButtonClickContent('buttonsMessage', 'yes', 'Sim', 0)).toEqual({
      buttonReply: { displayText: 'Sim', id: 'yes', index: 0 },
      type: 'plain',
    });
  });
});

describe('extractBaileysCommerce (order / product ids)', () => {
  // Field-for-field shape of an inbound order as WhatsApp sends it; ids and token are placeholders.
  const orderContent = {
    orderMessage: {
      orderId: '1000000000000001',
      token: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    },
  };

  it('extracts the order id and its single-order token', () => {
    expect(extractBaileysCommerce(orderContent, 'orderMessage').order).toEqual({
      orderId: '1000000000000001',
      token: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    });
  });

  it('keeps the order id when no token came with it', () => {
    const { order } = extractBaileysCommerce({ orderMessage: { orderId: '1' } }, 'orderMessage');
    expect(order).toEqual({ orderId: '1', token: undefined });
  });

  it('extracts the product id and its descriptive fields from a shared product card', () => {
    const { product } = extractBaileysCommerce(
      {
        productMessage: {
          businessOwnerJid: '100000000000@s.whatsapp.net',
          product: { productId: '2000000000000002', title: 'Sample', description: 'A sample' },
        },
      },
      'productMessage',
    );
    expect(product).toEqual({
      productId: '2000000000000002',
      title: 'Sample',
      description: 'A sample',
      businessOwnerJid: '100000000000@s.whatsapp.net',
    });
  });

  it('yields nothing when the id that makes it actionable is missing', () => {
    expect(extractBaileysCommerce({ orderMessage: { token: 'x' } }, 'orderMessage')).toEqual({});
    expect(extractBaileysCommerce({ productMessage: { product: { title: 'A' } } }, 'productMessage')).toEqual({});
  });

  it('yields nothing for a non-commerce content type', () => {
    expect(extractBaileysCommerce(orderContent, 'conversation')).toEqual({});
    expect(extractBaileysCommerce({}, undefined)).toEqual({});
  });
});

describe('isBaileysCatalogShare (the productMessage arm with no product)', () => {
  // There is no `catalogMessage` content type: sharing a whole catalog sends a `productMessage`
  // carrying `catalog` instead of `product`, which would otherwise surface as a `product` message
  // with no product object and an empty body.
  it('detects the catalog arm and maps it to unknown rather than product', () => {
    const content = { productMessage: { catalog: { title: 'Storefront' } } };
    expect(isBaileysCatalogShare(content)).toBe(true);
    expect(mapBaileysMessageType('productMessage', false, true)).toBe('unknown');
    expect(extractBaileysCommerce(content, 'productMessage')).toEqual({});
  });

  it('flattens the catalog title into the body so the message is not empty', () => {
    expect(extractBaileysBody({ productMessage: { catalog: { title: 'Storefront' } } })).toBe('Storefront');
  });

  it('is false for a real product card, and for a productMessage carrying both arms', () => {
    expect(isBaileysCatalogShare({ productMessage: { product: { productId: '2' } } })).toBe(false);
    expect(isBaileysCatalogShare({ productMessage: { product: { productId: '2' }, catalog: { title: 'S' } } })).toBe(
      false,
    );
  });
});

describe('buildIncomingMessageFromBaileys (chatIdAlt and authorAlt)', () => {
  const baseFields: BaileysIncomingFields = {
    id: 'wamid.alt1',
    remoteJid: '628111000111@s.whatsapp.net',
    fromMe: false,
    body: 'hi',
    contentType: 'conversation',
    timestamp: 1_700_000_000,
    selfJid: '628000000000@s.whatsapp.net',
  };

  const toNeutral = (jid: string): string => {
    if (jid.endsWith('@s.whatsapp.net')) return `${jid.split('@')[0].split(':')[0]}@c.us`;
    if (jid.endsWith('@lid')) return `${jid.split('@')[0].split(':')[0]}@lid`;
    return jid;
  };

  it('surfaces a neutralized LID chatIdAlt on a phone 1:1 chat (stripping device suffix)', () => {
    const msg = buildIncomingMessageFromBaileys({ ...baseFields, remoteJidAlt: '999888777666:12@lid' }, toNeutral);
    expect(msg.chatId).toBe('628111000111@c.us');
    expect(msg.chatIdAlt).toBe('999888777666@lid');
  });

  it('surfaces a neutralized phone chatIdAlt on a LID 1:1 chat when LID stays unresolved', () => {
    const msg = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '999888777666@lid',
        remoteJidAlt: '628111000111:5@s.whatsapp.net',
      },
      toNeutral,
    );
    expect(msg.chatId).toBe('999888777666@lid');
    expect(msg.chatIdAlt).toBe('628111000111@c.us');
  });

  it('keeps the LID in chatIdAlt when normalizeJid already resolved a LID remoteJid to the phone in remoteJidAlt', () => {
    const resolvingNormalizer = (jid: string): string =>
      jid.startsWith('999888777666') ? '628111000111@c.us' : toNeutral(jid);
    const msg = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '999888777666@lid',
        remoteJidAlt: '628111000111@s.whatsapp.net',
      },
      resolvingNormalizer,
    );
    expect(msg.chatId).toBe('628111000111@c.us');
    expect(msg.chatIdAlt).toBe('999888777666@lid');
  });

  it('omits chatIdAlt when remoteJidAlt neutralizes to the same id as chatId', () => {
    const msg = buildIncomingMessageFromBaileys(
      { ...baseFields, remoteJidAlt: '628111000111:7@s.whatsapp.net' },
      toNeutral,
    );
    expect(msg.chatIdAlt).toBeUndefined();
    expect('chatIdAlt' in msg).toBe(false);
  });

  it('omits chatIdAlt when remoteJidAlt is a non-person JID (group or status)', () => {
    for (const remoteJidAlt of ['120363000000000000@g.us', 'status@broadcast', '12345@newsletter']) {
      const msg = buildIncomingMessageFromBaileys({ ...baseFields, remoteJidAlt }, toNeutral);
      expect(msg.chatIdAlt).toBeUndefined();
      expect('chatIdAlt' in msg).toBe(false);
    }
  });

  it('surfaces authorAlt on group messages from participantAlt and omits chatIdAlt', () => {
    const msg = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '120363000000000000@g.us',
        remoteJidAlt: '999888777666@lid',
        participant: '628222000222@s.whatsapp.net',
        participantAlt: '555444333222:3@lid',
      },
      toNeutral,
    );
    expect(msg.chatIdAlt).toBeUndefined();
    expect(msg.author).toBe('628222000222@c.us');
    expect(msg.authorAlt).toBe('555444333222@lid');
  });

  it('omits authorAlt when participantAlt matches author or is not a person JID', () => {
    const same = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '120363000000000000@g.us',
        participant: '628222000222@s.whatsapp.net',
        participantAlt: '628222000222:4@s.whatsapp.net',
      },
      toNeutral,
    );
    expect(same.authorAlt).toBeUndefined();

    const nonPerson = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '120363000000000000@g.us',
        participant: '628222000222@s.whatsapp.net',
        participantAlt: 'status@broadcast',
      },
      toNeutral,
    );
    expect(nonPerson.authorAlt).toBeUndefined();
  });

  it('omits chatIdAlt on an outgoing broadcast list even when remoteJidAlt carries the sender LID', () => {
    const outgoingList = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '15555555555@broadcast',
        remoteJidAlt: '999888777666111@lid',
        participant: '628000000000@s.whatsapp.net',
        fromMe: true,
      },
      toNeutral,
    );
    expect(outgoingList.chatId).toBe('15555555555@broadcast');
    expect(outgoingList.chatIdAlt).toBeUndefined();
    expect('chatIdAlt' in outgoingList).toBe(false);

    // Received broadcast-list messages are filed under the sender's individual chat, where
    // remoteJidAlt is that sender's own alternate ID and stays valid.
    const incomingList = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '15555555555@broadcast',
        remoteJidAlt: '999888777666111@lid',
        participant: '628111000111@s.whatsapp.net',
        fromMe: false,
      },
      toNeutral,
    );
    expect(incomingList.chatId).toBe('628111000111@c.us');
    expect(incomingList.chatIdAlt).toBe('999888777666111@lid');
  });

  it('rejects malformed person-domain JIDs in remoteJidAlt and participantAlt via isIndividualWid', () => {
    for (const bad of ['not a person@lid', '123@lid', 'abc@s.whatsapp.net', '@c.us']) {
      const dm = buildIncomingMessageFromBaileys({ ...baseFields, remoteJidAlt: bad }, toNeutral);
      expect(dm.chatIdAlt).toBeUndefined();
      expect('chatIdAlt' in dm).toBe(false);

      const group = buildIncomingMessageFromBaileys(
        {
          ...baseFields,
          remoteJid: '120363000000000000@g.us',
          participant: '628222000222@s.whatsapp.net',
          participantAlt: bad,
        },
        toNeutral,
      );
      expect(group.authorAlt).toBeUndefined();
      expect('authorAlt' in group).toBe(false);
    }
  });

  it('omits chatIdAlt and authorAlt when canonical primary is outside the supplied pair or same kind', () => {
    // Rebound LID: rawPrimary is 999888777666@lid, rawAlt is 628111000111@s.whatsapp.net,
    // but normalizeJid resolved the LID to a different phone 628222000222@c.us.
    const reboundNormalizer = (jid: string): string =>
      jid.startsWith('999888777666') ? '628222000222@c.us' : toNeutral(jid);
    const dm = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '999888777666@lid',
        remoteJidAlt: '628111000111@s.whatsapp.net',
      },
      reboundNormalizer,
    );
    expect(dm.chatId).toBe('628222000222@c.us');
    expect(dm.chatIdAlt).toBeUndefined();
    expect('chatIdAlt' in dm).toBe(false);

    // Same-kind phone pair must never publish one phone as another phone's alias.
    const twoPhones = buildIncomingMessageFromBaileys(
      {
        ...baseFields,
        remoteJid: '628111000111@s.whatsapp.net',
        remoteJidAlt: '628222000222@s.whatsapp.net',
      },
      toNeutral,
    );
    expect(twoPhones.chatIdAlt).toBeUndefined();
    expect('chatIdAlt' in twoPhones).toBe(false);
  });
});

describe('extractBaileysHistoryContext', () => {
  it('extracts forwarding and identity-aware quotes without scanning for discarded timers or styling', () => {
    let expirationReads = 0;
    const contextInfo = {
      isForwarded: true,
      forwardingScore: 3,
      stanzaId: 'Q-HIST-1',
      participant: '628000000000:4@s.whatsapp.net',
      quotedMessage: { conversation: 'earlier text' },
      mentionedJid: ['628111000111@s.whatsapp.net'],
      get expiration() {
        expirationReads += 1;
        return 86400;
      },
    };
    const content: BaileysContextContent = {
      extendedTextMessage: {
        contextInfo,
        backgroundArgb: 0xff112233,
        font: 2,
      },
    };

    const result = extractBaileysHistoryContext(content, {
      jid: '628000000000@c.us',
      lid: '999888777666@lid',
    });

    expect(result).toEqual({
      isForwarded: true,
      forwardingScore: 3,
      quotedMessage: {
        id: 'Q-HIST-1',
        body: 'earlier text',
        fromMe: true,
      },
    });
    expect(expirationReads).toBe(0);
    expect('ephemeralDuration' in result).toBe(false);
    expect('mentionedJids' in result).toBe(false);
    expect('backgroundArgb' in result).toBe(false);
    expect('font' in result).toBe(false);
  });

  it('extracts quotedMessage with fromMe from contactMessage without requiring a fixed carrier list', () => {
    const result = extractBaileysHistoryContext(
      {
        contactMessage: {
          contextInfo: {
            stanzaId: 'Q-CONTACT-1',
            participant: '628000000000:2@s.whatsapp.net',
            quotedMessage: { conversation: 'who is that?' },
          },
        },
      },
      { jid: '628000000000@c.us', lid: '999888777666@lid' },
      'contactMessage',
    );

    expect(result).toEqual({
      quotedMessage: {
        id: 'Q-CONTACT-1',
        body: 'who is that?',
        fromMe: true,
      },
    });
  });
});
