# Agent name prefix on manual text sends

## Problem

When an agent sends a plain text message to a customer from the Inbox, the customer has no way to know which teammate is writing (shared inbox, multiple agents). The customer should see the sender's name.

## Scope

- Applies **only** to `POST /api/whatsapp/send` (the dashboard Inbox send path), and **only** when `message_type === 'text'`.
- Explicitly out of scope: media captions, interactive messages, template sends, automation-triggered sends, AI auto-reply sends, broadcast sends, and the public `/api/v1/messages` API (API-key auth, no human agent behind it).

## Behavior

1. `route.ts` (`/api/whatsapp/send`) already resolves `userId` via `requireRole('agent')`. It additionally looks up `profiles.full_name` for that `userId`.
2. That name is passed as a new optional `senderName` field on `SendMessageParams` into `sendMessageToConversation`.
3. Inside the plain-text branch of the send core's `attempt()` closure (the final `sendTextMessage({ ...evoBase, to: phone, text: contentText!, ... })` call — not the template/media/interactive branches), if `senderName` is a non-empty string, the text actually sent to the Evolution API is:

   ```
   *<senderName>:*
   <original contentText>
   ```

   using WhatsApp's `*bold*` markdown syntax.
4. If `senderName` is missing/null/empty (profile has no `full_name`), the message is sent unprefixed — no error, no fallback identifier.
5. The persisted `messages.content_text` row, and everything the Inbox UI renders, stays the original unprefixed text. Only the outbound WhatsApp payload carries the prefix.

## Non-goals

- No UI changes.
- No change to how names are displayed inside the CRM itself.
- No configurability (e.g. no per-account toggle) — always on for manual text sends.
