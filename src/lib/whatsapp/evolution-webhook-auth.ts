import crypto from 'node:crypto'

/**
 * Validate the `?token=` query param on an inbound Evolution API
 * webhook POST against the account's stored `webhook_secret`.
 *
 * Evolution API has no built-in request-signing scheme equivalent to
 * Meta's HMAC header, so the secret is embedded directly in the
 * webhook URL the user pastes into their Evolution instance's
 * settings (see Task 9's Settings UI) — this function is the
 * corresponding server-side check.
 */
export function verifyEvolutionWebhookToken(
  providedToken: string | null,
  storedSecret: string | null,
): boolean {
  if (!providedToken || !storedSecret) return false
  const a = Buffer.from(providedToken)
  const b = Buffer.from(storedSecret)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}
