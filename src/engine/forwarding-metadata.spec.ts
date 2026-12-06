import { normalizeForwardingMetadata } from './forwarding-metadata';

describe('normalizeForwardingMetadata', () => {
  it('keeps isForwarded and positive finite forwardingScore and implies isForwarded from score', () => {
    expect(normalizeForwardingMetadata({ isForwarded: true, forwardingScore: 5 })).toEqual({
      isForwarded: true,
      forwardingScore: 5,
    });
    expect(normalizeForwardingMetadata({ forwardingScore: 2 })).toEqual({
      isForwarded: true,
      forwardingScore: 2,
    });
    expect(normalizeForwardingMetadata({ isForwarded: true, forwardingScore: 0 })).toEqual({
      isForwarded: true,
    });
  });

  it('omits false flags and non-positive or non-finite scores', () => {
    for (const input of [
      null,
      undefined,
      {},
      { isForwarded: false },
      { isForwarded: false, forwardingScore: 0 },
      { forwardingScore: -1 },
      { forwardingScore: Number.NaN },
      { forwardingScore: Number.POSITIVE_INFINITY },
    ]) {
      const result = normalizeForwardingMetadata(input);
      expect(result).toEqual({});
      expect('isForwarded' in result).toBe(false);
      expect('forwardingScore' in result).toBe(false);
    }
  });
});
