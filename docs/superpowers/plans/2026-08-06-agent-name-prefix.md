# Agent Name Prefix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When an agent sends a plain text message from the Inbox, prefix the text actually delivered to WhatsApp with the sending agent's name in bold (`*Name:*\n<text>`), without changing what's stored in the DB or shown in the CRM's own message bubble.

**Architecture:** `sendMessageToConversation` (the shared send core in `src/lib/whatsapp/send-message.ts`) gains an optional `senderName` param on `SendMessageParams`. Only the plain-text branch of its internal `attempt()` closure uses it to build the outbound text; the `content_text` persisted to `messages` is untouched. The caller (`src/app/api/whatsapp/send/route.ts`, the only route this plan wires up) looks up the acting agent's `profiles.full_name` and passes it through.

**Tech Stack:** Next.js route handlers, Supabase JS client, Vitest.

## Global Constraints

- Applies only to `message_type === 'text'` sent via `POST /api/whatsapp/send`. Media captions, interactive, template, automation/AI/broadcast sends, and `/api/v1/messages` are unaffected — do not touch those call sites.
- Prefix format is exactly `*<full_name>:*\n<original text>` (WhatsApp bold markdown, colon inside the bold span, single newline).
- If `full_name` is missing/null/empty, send the original text with no prefix — no error, no fallback identifier.
- `messages.content_text` in the DB always stores the original, unprefixed text.
- No DB schema changes — `profiles.full_name` already exists (migration 001).

---

### Task 1: Add `senderName` to the send core's plain-text branch

**Files:**
- Modify: `src/lib/whatsapp/send-message.ts:72-87` (the `SendMessageParams` interface), and the plain-text send call at `src/lib/whatsapp/send-message.ts:411`
- Test: `src/lib/whatsapp/send-message.test.ts`

**Interfaces:**
- Consumes: nothing new from outside this file.
- Produces: `SendMessageParams.senderName?: string | null` — Task 2's route reads this name from `profiles` and passes it in.

- [ ] **Step 1: Write the failing test**

Add this new `describe` block at the end of `src/lib/whatsapp/send-message.test.ts` (after the existing `describe('SendMessageError', ...)` block, so it's the last thing in the file):

```typescript
describe('sendMessageToConversation — senderName prefix on plain text', () => {
  function mockDb() {
    function builder(table: string) {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ['select', 'eq', 'update']) b[m] = vi.fn(chain);
      const result = () => {
        switch (table) {
          case 'conversations':
            return {
              data: {
                id: 'cv-1',
                account_id: 'acct-1',
                contact: { id: 'contact-1', phone: '+15551234567' },
              },
              error: null,
            };
          case 'whatsapp_config':
            return {
              data: {
                id: 'cfg-1',
                account_id: 'acct-1',
                instance_name: 'INST-1',
                base_url: 'https://evo.example.com',
                access_token: 'enc-token',
              },
              error: null,
            };
          case 'messages':
            return {
              data: { id: 'msg-1', conversation_id: 'cv-1' },
              error: null,
            };
          default:
            return { data: null, error: null };
        }
      };
      b.insert = vi.fn(chain);
      b.single = vi.fn(() => Promise.resolve(result()));
      b.maybeSingle = vi.fn(() => Promise.resolve(result()));
      return b;
    }
    return { from: vi.fn((t: string) => builder(t)) } as unknown as SupabaseClient;
  }

  async function sendAndCaptureText(senderName: string | null | undefined) {
    const sendTextMessage = vi.fn(async () => ({ messageId: 'wamid-1' }));
    vi.doMock('@/lib/whatsapp/evolution-api', () => ({
      sendTextMessage,
      sendMediaMessage: vi.fn(),
      sendInteractiveButtons: vi.fn(),
      sendInteractiveList: vi.fn(),
    }));
    vi.doMock('@/lib/whatsapp/encryption', () => ({
      decrypt: vi.fn(() => 'plaintext-token'),
      encrypt: vi.fn(() => 'enc-token'),
      isLegacyFormat: vi.fn(() => false),
    }));
    vi.doMock('@/lib/flows/admin-client', () => ({
      supabaseAdmin: () => ({
        from: () => {
          const b: Record<string, unknown> = {};
          const chain = () => b;
          for (const m of ['update', 'eq', 'select']) b[m] = vi.fn(chain);
          b.then = (resolve: (v: unknown) => unknown) =>
            resolve({ data: null, error: null });
          return b;
        },
      }),
    }));
    vi.resetModules();
    const { sendMessageToConversation: send } = await import('./send-message');

    await send(mockDb(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Olá seja bem vindo',
      senderName,
    });

    const sentText = sendTextMessage.mock.calls[0][0].text as string;

    vi.doUnmock('@/lib/whatsapp/evolution-api');
    vi.doUnmock('@/lib/whatsapp/encryption');
    vi.doUnmock('@/lib/flows/admin-client');
    vi.resetModules();

    return sentText;
  }

  it('prefixes the outbound text with the bolded sender name', async () => {
    const text = await sendAndCaptureText('Gabriel Amaral');
    expect(text).toBe('*Gabriel Amaral:*\nOlá seja bem vindo');
  });

  it('sends the plain text unprefixed when senderName is absent', async () => {
    const text = await sendAndCaptureText(undefined);
    expect(text).toBe('Olá seja bem vindo');
  });

  it('sends the plain text unprefixed when senderName is an empty string', async () => {
    const text = await sendAndCaptureText('');
    expect(text).toBe('Olá seja bem vindo');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/lib/whatsapp/send-message.test.ts -t "senderName prefix"`
Expected: FAIL — the first test fails because `senderName` isn't wired up yet, so the captured text is `'Olá seja bem vindo'` instead of the prefixed string (the other two tests pass trivially since they already expect no prefix, but run them all together to confirm the file compiles and only the prefix behavior is missing).

- [ ] **Step 3: Implement**

In `src/lib/whatsapp/send-message.ts`, add `senderName` to the `SendMessageParams` interface (around line 86, right after `replyToMessageId`):

```typescript
export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  /**
   * Display name of the human agent sending this message, prefixed in
   * bold onto plain-text sends only (`*name:*\n<text>`) so the customer
   * can see who's writing in a shared inbox. Never persisted to
   * `messages.content_text` — only affects the outbound WhatsApp
   * payload. Omit/empty for non-human senders (automations, AI
   * auto-reply, broadcasts) and for the public v1 API.
   */
  senderName?: string | null;
}
```

Destructure it in `sendMessageToConversation` (around line 188-200, in the params destructure):

```typescript
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
    senderName,
  } = params;
```

Then change the plain-text send call (currently line 411):

```typescript
    const result = await sendTextMessage({ ...evoBase, to: phone, text: contentText!, contextMessageId });
    return result.messageId;
```

to:

```typescript
    const outboundText = senderName
      ? `*${senderName}:*\n${contentText!}`
      : contentText!;
    const result = await sendTextMessage({ ...evoBase, to: phone, text: outboundText, contextMessageId });
    return result.messageId;
```

Do NOT touch the template, media, or interactive branches above it — the prefix applies only to this final plain-text branch. Do NOT touch the `messages` insert below (around line 481), which must keep persisting `contentText`, not `outboundText`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/lib/whatsapp/send-message.test.ts`
Expected: PASS — all tests in the file, including the three new ones.

- [ ] **Step 5: Commit**

```bash
git add src/lib/whatsapp/send-message.ts src/lib/whatsapp/send-message.test.ts
git commit -m "feat(whatsapp): prefix outbound text sends with the sending agent's name"
```

---

### Task 2: Wire the agent's profile name into the send route

**Files:**
- Modify: `src/app/api/whatsapp/send/route.ts:35` (right after `requireRole('agent')`) and the `sendMessageToConversation` call (currently lines 156-168)
- Test: `src/app/api/whatsapp/send/route.test.ts` — check whether this file exists first; if it doesn't, skip writing a route-level test and rely on Task 1's core-level coverage (note this explicitly when reporting Task 2 done).

**Interfaces:**
- Consumes: `SendMessageParams.senderName` from Task 1.
- Produces: nothing new — this is the terminal wiring task.

- [ ] **Step 1: Check for an existing route test file**

Run: `test -f src/app/api/whatsapp/send/route.test.ts && echo EXISTS || echo MISSING`

If `EXISTS`, open it, find the existing pattern used to mock `requireRole` and `sendMessageToConversation`, and add one test asserting that `sendMessageToConversation` is called with `senderName` equal to the mocked profile's `full_name`. Follow that file's own mocking conventions rather than inventing a new pattern — this plan cannot predict its exact shape.

If `MISSING`, skip straight to Step 2 (implementation) — Task 1's tests already cover the prefixing logic; this task is pure plumbing with no new branching logic to unit test in isolation.

- [ ] **Step 2: Implement**

In `src/app/api/whatsapp/send/route.ts`, right after this existing line (currently line 35):

```typescript
    const { supabase, accountId, userId } = await requireRole('agent')
```

add a profile lookup:

```typescript
    // Looked up for the outbound name-prefix feature — see
    // sendMessageToConversation's `senderName` param. Best-effort: a
    // missing/null full_name just means the send goes out unprefixed.
    const { data: profile } = await supabase
      .from('profiles')
      .select('full_name')
      .eq('user_id', userId)
      .maybeSingle()
    const senderName = profile?.full_name || null
```

Then add `senderName` to the `sendMessageToConversation` call (currently lines 156-168):

```typescript
      const result = await sendMessageToConversation(supabase, accountId, {
        conversationId,
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        filename,
        templateName: template_name,
        templateLanguage: template_language,
        templateParams: template_params,
        templateMessageParams: template_message_params,
        interactivePayload: interactive_payload,
        replyToMessageId: reply_to_message_id,
        senderName,
      })
```

- [ ] **Step 3: Run the full whatsapp test suite**

Run: `npx vitest run src/lib/whatsapp src/app/api/whatsapp`
Expected: PASS — no existing test asserts on the exact shape of the `sendMessageToConversation` call args in this route, so this wiring should not break anything already passing.

- [ ] **Step 4: Manual verification against production**

This route talks to the real Evolution API in production — there is no local Evolution instance to send through in dev. After deploying, send one plain-text message from the Inbox to a real test contact and confirm the recipient sees `*Your Name:*` on its own bold line above the message, and that the Inbox's own message bubble still shows only the plain text (no prefix).

- [ ] **Step 5: Commit**

```bash
git add src/app/api/whatsapp/send/route.ts
git commit -m "feat(whatsapp): pass sending agent's profile name into send-message core"
```
