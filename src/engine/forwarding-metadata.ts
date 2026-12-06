export interface ForwardingMetadata {
  isForwarded?: true;
  forwardingScore?: number;
}

/**
 * Normalize WhatsApp forwarding metadata across engines and row persistence: a finite positive
 * `forwardingScore` implies `isForwarded: true`, and `isForwarded: false` (or absent/non-positive
 * score) is omitted.
 */
export function normalizeForwardingMetadata(
  input: { isForwarded?: boolean | null; forwardingScore?: number | null } | null | undefined,
): ForwardingMetadata {
  const forwardingScore =
    typeof input?.forwardingScore === 'number' && Number.isFinite(input.forwardingScore) && input.forwardingScore > 0
      ? input.forwardingScore
      : undefined;
  const isForwarded = input?.isForwarded === true || forwardingScore !== undefined ? true : undefined;
  return {
    ...(isForwarded ? { isForwarded: true as const } : {}),
    ...(forwardingScore !== undefined ? { forwardingScore } : {}),
  };
}
