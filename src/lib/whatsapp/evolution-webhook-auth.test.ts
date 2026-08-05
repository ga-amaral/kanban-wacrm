import { describe, expect, it } from 'vitest';
import { verifyEvolutionWebhookToken } from './evolution-webhook-auth';

describe('verifyEvolutionWebhookToken', () => {
  it('returns true when the provided token matches the stored secret', () => {
    expect(verifyEvolutionWebhookToken('abc123', 'abc123')).toBe(true);
  });
  it('returns false on mismatch', () => {
    expect(verifyEvolutionWebhookToken('wrong', 'abc123')).toBe(false);
  });
  it('returns false when either side is missing', () => {
    expect(verifyEvolutionWebhookToken(null, 'abc123')).toBe(false);
    expect(verifyEvolutionWebhookToken('abc123', null)).toBe(false);
    expect(verifyEvolutionWebhookToken('', '')).toBe(false);
  });
});
