# Evolution API Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every Meta WhatsApp Cloud API call in wacrm with calls to a self-hosted Evolution API instance, keeping the CRM's data model, UI shell, automations/flows/broadcasts, and every non-WhatsApp-transport behavior unchanged.

**Architecture:** All Meta-specific code lives behind `src/lib/whatsapp/meta-api.ts` (outbound) and `src/app/api/whatsapp/webhook/route.ts` (inbound). This plan replaces the outbound client with `src/lib/whatsapp/evolution-api.ts` (same function names/shapes so callers barely change), replaces the inbound receiver with `src/app/api/evolution/webhook/route.ts` (new payload shape, same downstream DB/automations/flows logic reused verbatim), repurposes the `whatsapp_config` table for Evolution credentials, and removes the Meta-only template-approval workflow (templates become plain text/media sends with variable substitution — no more submit/edit/delete/sync-with-Meta).

**Tech Stack:** Next.js App Router, Supabase (Postgres, no ORM — `@supabase/supabase-js` directly), Vitest for tests, plain hand-written SQL migrations in `supabase/migrations/`.

## Global Constraints

- Single Evolution API instance per account (same one-row-per-account model `whatsapp_config` already has via `UNIQUE(account_id)`).
- Evolution API is self-hosted; credentials (base URL, instance name, API key) are pasted by the user into Settings — no QR code flow inside the CRM.
- Inbound media is stored exactly as the webhook delivers it (base64 → `data:` URI, or a plain URL if that's what arrives) — no re-download, no own storage bucket.
- Templates lose all Meta submission/approval/sync workflow. What remains is a local "canned message" (name + header/body/footer text + variables) sent as plain text/media at send time — used by manual sends, Broadcasts, and the `send_template` step in Automations/Flows.
- Every DB write outside `whatsapp_config` / `message_templates` (contacts, conversations, messages, automations, flows, broadcasts, webhooks-to-third-parties) keeps its current schema and logic untouched.
- `ENCRYPTION_KEY` / AES-256-GCM (`src/lib/whatsapp/encryption.ts`) is reused as-is for the Evolution API key — do not touch that file.
- Do not commit changes to git as part of this work (per explicit user instruction in this session) unless the user later asks for it.

---

## Task 1: Database migration — repurpose `whatsapp_config`, simplify `message_templates`

**Files:**
- Create: `supabase/migrations/037_evolution_api_migration.sql`
- Modify: `src/types/index.ts:269-336` (`WhatsAppConfig` + `MessageTemplate` interfaces)

**Interfaces:**
- Produces: the `whatsapp_config` row shape every later task reads/writes: `{ id, account_id, user_id, instance_name, base_url, access_token, webhook_secret, status, connected_at, created_at, updated_at }`.
- Produces: the simplified `message_templates` row shape: `{ id, account_id, user_id, name, category, language, header_type, header_content, header_media_url, body_text, footer_text, sample_values, created_at, updated_at }` (no more `meta_template_id`, `status`, `rejection_reason`, `quality_score`, `submission_error`, `last_submitted_at`, `header_handle`, `buttons`).

- [ ] **Step 1: Write the migration**

```sql
-- supabase/migrations/037_evolution_api_migration.sql

-- ============================================================
-- WHATSAPP_CONFIG → Evolution API credentials
-- ============================================================
ALTER TABLE whatsapp_config
  DROP COLUMN IF EXISTS waba_id,
  DROP COLUMN IF EXISTS verify_token,
  DROP COLUMN IF EXISTS registered_at,
  DROP COLUMN IF EXISTS subscribed_apps_at,
  DROP COLUMN IF EXISTS last_registration_error;

ALTER TABLE whatsapp_config
  RENAME COLUMN phone_number_id TO instance_name;

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS base_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS webhook_secret TEXT NOT NULL DEFAULT encode(gen_random_bytes(24), 'hex');

ALTER TABLE whatsapp_config
  ALTER COLUMN base_url DROP DEFAULT,
  ALTER COLUMN webhook_secret DROP DEFAULT;

-- ============================================================
-- MESSAGE_TEMPLATES → drop Meta-approval-only columns
-- ============================================================
ALTER TABLE message_templates
  DROP COLUMN IF EXISTS meta_template_id,
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS rejection_reason,
  DROP COLUMN IF EXISTS quality_score,
  DROP COLUMN IF EXISTS submission_error,
  DROP COLUMN IF EXISTS last_submitted_at,
  DROP COLUMN IF EXISTS header_handle,
  DROP COLUMN IF EXISTS buttons;
```

- [ ] **Step 2: Apply the migration locally and confirm it runs cleanly**

Run: `supabase db reset` (or your existing local-dev migration-apply command — see `docker-compose.yml` / `supabase/` README for this repo's convention).
Expected: migration `037_evolution_api_migration.sql` applies with no errors; `\d whatsapp_config` in `psql` shows `instance_name`, `base_url`, `webhook_secret`, no `waba_id`/`verify_token`/`registered_at`/`subscribed_apps_at`/`last_registration_error`; `\d message_templates` shows no `meta_template_id`/`status`/`rejection_reason`/`quality_score`/`submission_error`/`last_submitted_at`/`header_handle`/`buttons`.

- [ ] **Step 3: Update `WhatsAppConfig` and `MessageTemplate` types**

In `src/types/index.ts`, replace lines 269-288 (`WhatsAppConfig`):

```typescript
export interface WhatsAppConfig {
  id: string;
  user_id: string;
  account_id: string;
  /** Evolution API instance name (as created on your Evolution server). */
  instance_name: string;
  /** Evolution API base URL, e.g. "https://evolution.example.com". */
  base_url: string;
  /** Evolution API key for this instance. Encrypted at rest (AES-256-GCM). */
  access_token: string;
  /** Random secret embedded in the webhook URL; validates inbound POSTs. */
  webhook_secret: string;
  status: 'connected' | 'disconnected';
  connected_at?: string;
}
```

Replace lines 294-336 (`MessageTemplateStatus` through `MessageTemplate`) with:

```typescript
export interface TemplateSampleValues {
  body?: string[];
  header?: string[];
}

export interface MessageTemplate {
  id: string;
  user_id: string;
  account_id: string;
  name: string;
  category: 'Marketing' | 'Utility' | 'Authentication';
  language?: string;
  header_type?: 'text' | 'image' | 'video' | 'document';
  header_content?: string;
  header_media_url?: string;
  body_text: string;
  footer_text?: string;
  sample_values?: TemplateSampleValues;
  created_at: string;
}
```

Remove the now-unused `TemplateButton` export (lines 304-308) — grep for `TemplateButton` after this change and remove any import that becomes unused as later tasks touch those files (Task 14 handles `template-manager.tsx`).

- [ ] **Step 4: Commit is skipped per user instruction — leave working tree as-is; move to Task 2.**

---

## Task 2: Evolution API client (`evolution-api.ts`)

**Files:**
- Create: `src/lib/whatsapp/evolution-api.ts`
- Create: `src/lib/whatsapp/evolution-api.test.ts`
- Delete (end of this task, once Task 4/11/12/13 have migrated off it): `src/lib/whatsapp/meta-api.ts` — **do not delete yet**, later tasks still import from it. Deletion happens in Task 7.

**Interfaces:**
- Consumes: nothing new (plain `fetch`).
- Produces (used by Tasks 3, 4, 10, 11, 12, 13):
  - `sendTextMessage(args: { baseUrl, instanceName, apiKey, to, text, contextMessageId? }): Promise<{ messageId: string }>`
  - `sendMediaMessage(args: { baseUrl, instanceName, apiKey, to, kind: MediaKind, link, caption?, filename?, contextMessageId? }): Promise<{ messageId: string }>`
  - `sendReactionMessage(args: { baseUrl, instanceName, apiKey, to, targetMessageId, emoji }): Promise<{ messageId: string }>`
  - `sendInteractiveButtons(args: { baseUrl, instanceName, apiKey, to, bodyText, headerText?, footerText?, buttons: InteractiveButton[], contextMessageId? }): Promise<{ messageId: string }>` — tries a native Evolution buttons call; on any non-2xx response, falls back to a numbered-text `sendTextMessage`.
  - `sendInteractiveList(args: { baseUrl, instanceName, apiKey, to, bodyText, buttonLabel, headerText?, footerText?, sections: InteractiveListSection[], contextMessageId? }): Promise<{ messageId: string }>` — same fallback behavior.
  - `markAsRead(args: { baseUrl, instanceName, apiKey, remoteJid, messageId }): Promise<void>`
  - `getConnectionState(args: { baseUrl, instanceName, apiKey }): Promise<{ state: string }>`
  - `INTERACTIVE_LIMITS`, `InteractiveButton`, `InteractiveListRow`, `InteractiveListSection`, `MediaKind` — re-exported with the same shapes `src/lib/whatsapp/interactive.ts` already imports from `meta-api.ts` today, so Task 7's import-path swap in `interactive.ts` is a one-line change.

- [ ] **Step 1: Write the failing tests**

```typescript
// src/lib/whatsapp/evolution-api.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sendTextMessage,
  sendMediaMessage,
  sendReactionMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  markAsRead,
  getConnectionState,
} from './evolution-api';

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
function errorResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const base = { baseUrl: 'https://evo.example.com', instanceName: 'main', apiKey: 'key123' };

describe('sendTextMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG1' } }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs to /message/sendText/{instance} with apikey header', async () => {
    const result = await sendTextMessage({ ...base, to: '5511999999999', text: 'hi' });
    expect(result).toEqual({ messageId: 'MSG1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendText/main');
    expect(init.headers.apikey).toBe('key123');
    const body = JSON.parse(init.body);
    expect(body.number).toBe('5511999999999');
    expect(body.text).toBe('hi');
  });

  it('throws with the Evolution error message on non-2xx', async () => {
    fetchMock.mockResolvedValue(errorResponse(400, { message: 'invalid number' }));
    await expect(
      sendTextMessage({ ...base, to: 'bad', text: 'hi' }),
    ).rejects.toThrow('invalid number');
  });
});

describe('sendMediaMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG2' } }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs to /message/sendMedia/{instance} with mediatype + media link', async () => {
    const result = await sendMediaMessage({
      ...base,
      to: '5511999999999',
      kind: 'image',
      link: 'https://files.example.com/a.jpg',
      caption: 'look',
    });
    expect(result).toEqual({ messageId: 'MSG2' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendMedia/main');
    const body = JSON.parse(init.body);
    expect(body.mediatype).toBe('image');
    expect(body.media).toBe('https://files.example.com/a.jpg');
    expect(body.caption).toBe('look');
  });
});

describe('sendReactionMessage', () => {
  it('POSTs to /message/sendReaction/{instance}', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG3' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendReactionMessage({
      ...base,
      to: '5511999999999',
      targetMessageId: 'MSG1',
      emoji: '👍',
    });
    expect(result).toEqual({ messageId: 'MSG3' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendReaction/main');
    vi.unstubAllGlobals();
  });
});

describe('sendInteractiveButtons', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends native buttons on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendInteractiveButtons({
      ...base,
      to: '5511999999999',
      bodyText: 'Pick one',
      buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    });
    expect(result).toEqual({ messageId: 'MSG4' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendButtons/main');
  });

  it('falls back to numbered text when the native call fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(500, { message: 'buttons unsupported' }))
      .mockResolvedValueOnce(okResponse({ key: { id: 'MSG5' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendInteractiveButtons({
      ...base,
      to: '5511999999999',
      bodyText: 'Pick one',
      buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    });
    expect(result).toEqual({ messageId: 'MSG5' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[1];
    expect(fallbackUrl).toBe('https://evo.example.com/message/sendText/main');
    const body = JSON.parse(fallbackInit.body);
    expect(body.text).toContain('Pick one');
    expect(body.text).toContain('1. A');
    expect(body.text).toContain('2. B');
  });
});

describe('markAsRead', () => {
  it('POSTs to /chat/markMessageAsRead/{instance}', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({}));
    vi.stubGlobal('fetch', fetchMock);
    await markAsRead({ ...base, remoteJid: '5511999999999@s.whatsapp.net', messageId: 'MSG1' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/chat/markMessageAsRead/main');
    vi.unstubAllGlobals();
  });
});

describe('getConnectionState', () => {
  it('GETs /instance/connectionState/{instance}', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({ instance: { state: 'open' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await getConnectionState(base);
    expect(result).toEqual({ state: 'open' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/instance/connectionState/main');
    vi.unstubAllGlobals();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/lib/whatsapp/evolution-api.test.ts`
Expected: FAIL — `evolution-api.ts` does not exist yet.

- [ ] **Step 3: Write the implementation**

```typescript
// src/lib/whatsapp/evolution-api.ts

/**
 * Evolution API client — self-hosted WhatsApp gateway (Baileys-based).
 * Every function takes one options object (named params), matching the
 * convention `meta-api.ts` used, so callers migrating off Meta only
 * change their import + add `baseUrl`/rename `phoneNumberId`→`instanceName`
 * and `accessToken`→`apiKey`.
 *
 * Evolution API reference (self-hosted instance's own Swagger UI is the
 * source of truth for your deployed version — endpoint names below match
 * the widely-deployed v1/v2 REST surface):
 *   POST   /message/sendText/{instance}
 *   POST   /message/sendMedia/{instance}
 *   POST   /message/sendReaction/{instance}
 *   POST   /message/sendButtons/{instance}
 *   POST   /message/sendList/{instance}
 *   POST   /chat/markMessageAsRead/{instance}
 *   GET    /instance/connectionState/{instance}
 */

export interface EvolutionSendResult {
  messageId: string;
}

interface EvolutionErrorBody {
  message?: string | string[];
  error?: string;
}

async function throwEvolutionError(response: Response, fallback: string): Promise<never> {
  let message = fallback;
  try {
    const data = (await response.json()) as EvolutionErrorBody;
    if (Array.isArray(data.message)) message = data.message.join('; ');
    else if (typeof data.message === 'string') message = data.message;
    else if (data.error) message = data.error;
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  throw new Error(message);
}

interface EvolutionBaseArgs {
  baseUrl: string;
  instanceName: string;
  apiKey: string;
}

function endpoint(base: EvolutionBaseArgs, path: string): string {
  return `${base.baseUrl.replace(/\/+$/, '')}/${path}/${base.instanceName}`;
}

async function evolutionPost(
  base: EvolutionBaseArgs,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(endpoint(base, path), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: base.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwEvolutionError(response, `Evolution API error: ${response.status}`);
  }
  return response.json();
}

function extractMessageId(data: unknown): string {
  const id = (data as { key?: { id?: string } })?.key?.id;
  if (!id) throw new Error('Evolution API accepted the send but returned no message id.');
  return id;
}

// ============================================================
// Sending
// ============================================================

export interface SendTextMessageArgs extends EvolutionBaseArgs {
  to: string;
  text: string;
  /** Evolution message id of the message being replied to (quote preview). */
  contextMessageId?: string;
}

export async function sendTextMessage(args: SendTextMessageArgs): Promise<EvolutionSendResult> {
  const { to, text, contextMessageId, ...base } = args;
  const body: Record<string, unknown> = { number: to, text };
  if (contextMessageId) body.quoted = { key: { id: contextMessageId } };
  const data = await evolutionPost(base, 'message/sendText', body);
  return { messageId: extractMessageId(data) };
}

export type MediaKind = 'image' | 'video' | 'document' | 'audio';

export interface SendMediaMessageArgs extends EvolutionBaseArgs {
  to: string;
  kind: MediaKind;
  /** Public URL Evolution fetches at send time. */
  link: string;
  caption?: string;
  /** Document-only file name. */
  filename?: string;
  contextMessageId?: string;
}

export async function sendMediaMessage(args: SendMediaMessageArgs): Promise<EvolutionSendResult> {
  const { to, kind, link, caption, filename, contextMessageId, ...base } = args;
  if (!link) throw new Error('sendMediaMessage requires a link.');
  const body: Record<string, unknown> = {
    number: to,
    mediatype: kind,
    media: link,
  };
  if (caption && kind !== 'audio') body.caption = caption;
  if (kind === 'document' && filename) body.fileName = filename;
  if (contextMessageId) body.quoted = { key: { id: contextMessageId } };
  const data = await evolutionPost(base, 'message/sendMedia', body);
  return { messageId: extractMessageId(data) };
}

export interface SendReactionMessageArgs extends EvolutionBaseArgs {
  to: string;
  targetMessageId: string;
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string;
}

export async function sendReactionMessage(
  args: SendReactionMessageArgs,
): Promise<EvolutionSendResult> {
  const { to, targetMessageId, emoji, ...base } = args;
  const data = await evolutionPost(base, 'message/sendReaction', {
    key: { remoteJid: to, id: targetMessageId, fromMe: false },
    reaction: emoji,
  });
  return { messageId: extractMessageId(data) };
}

// ============================================================
// Interactive (buttons + list) — best-effort with text fallback.
//
// Evolution/Baileys button + list support is unreliable across
// WhatsApp client versions. Rather than fail the send outright, a
// non-2xx response from the native call falls back to a plain
// numbered-text message so the customer still gets something
// actionable.
// ============================================================

export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const;

export interface InteractiveButton {
  id: string;
  title: string;
}

export interface InteractiveListRow {
  id: string;
  title: string;
  description?: string;
}

export interface InteractiveListSection {
  title?: string;
  rows: InteractiveListRow[];
}

function numberedButtonsText(bodyText: string, buttons: InteractiveButton[]): string {
  const lines = buttons.map((b, i) => `${i + 1}. ${b.title}`);
  return `${bodyText}\n\n${lines.join('\n')}`;
}

function numberedListText(bodyText: string, sections: InteractiveListSection[]): string {
  const lines: string[] = [];
  let n = 1;
  for (const section of sections) {
    if (section.title) lines.push(`*${section.title}*`);
    for (const row of section.rows) {
      lines.push(`${n}. ${row.title}${row.description ? ` — ${row.description}` : ''}`);
      n++;
    }
  }
  return `${bodyText}\n\n${lines.join('\n')}`;
}

export interface SendInteractiveButtonsArgs extends EvolutionBaseArgs {
  to: string;
  bodyText: string;
  headerText?: string;
  footerText?: string;
  buttons: InteractiveButton[];
  contextMessageId?: string;
}

export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs,
): Promise<EvolutionSendResult> {
  const { to, bodyText, headerText, footerText, buttons, contextMessageId, ...base } = args;
  try {
    const body: Record<string, unknown> = {
      number: to,
      title: headerText,
      description: bodyText,
      footer: footerText,
      buttons: buttons.map((b) => ({ buttonText: b.title, buttonId: b.id })),
    };
    if (contextMessageId) body.quoted = { key: { id: contextMessageId } };
    const data = await evolutionPost(base, 'message/sendButtons', body);
    return { messageId: extractMessageId(data) };
  } catch (err) {
    console.warn(
      '[evolution-api] native buttons send failed, falling back to text:',
      err instanceof Error ? err.message : err,
    );
    return sendTextMessage({ ...base, to, text: numberedButtonsText(bodyText, buttons), contextMessageId });
  }
}

export interface SendInteractiveListArgs extends EvolutionBaseArgs {
  to: string;
  bodyText: string;
  buttonLabel: string;
  headerText?: string;
  footerText?: string;
  sections: InteractiveListSection[];
  contextMessageId?: string;
}

export async function sendInteractiveList(
  args: SendInteractiveListArgs,
): Promise<EvolutionSendResult> {
  const { to, bodyText, buttonLabel, headerText, footerText, sections, contextMessageId, ...base } =
    args;
  try {
    const body: Record<string, unknown> = {
      number: to,
      title: headerText,
      description: bodyText,
      footerText,
      buttonText: buttonLabel,
      sections: sections.map((s) => ({
        title: s.title,
        rows: s.rows.map((r) => ({ title: r.title, description: r.description, rowId: r.id })),
      })),
    };
    if (contextMessageId) body.quoted = { key: { id: contextMessageId } };
    const data = await evolutionPost(base, 'message/sendList', body);
    return { messageId: extractMessageId(data) };
  } catch (err) {
    console.warn(
      '[evolution-api] native list send failed, falling back to text:',
      err instanceof Error ? err.message : err,
    );
    return sendTextMessage({
      ...base,
      to,
      text: numberedListText(bodyText, sections),
      contextMessageId,
    });
  }
}

// ============================================================
// Read receipts + connection status
// ============================================================

export interface MarkAsReadArgs extends EvolutionBaseArgs {
  remoteJid: string;
  messageId: string;
}

export async function markAsRead(args: MarkAsReadArgs): Promise<void> {
  const { remoteJid, messageId, ...base } = args;
  await evolutionPost(base, 'chat/markMessageAsRead', {
    readMessages: [{ remoteJid, id: messageId, fromMe: false }],
  });
}

export async function getConnectionState(
  args: EvolutionBaseArgs,
): Promise<{ state: string }> {
  const response = await fetch(endpoint(args, 'instance/connectionState'), {
    headers: { apikey: args.apiKey },
  });
  if (!response.ok) {
    await throwEvolutionError(response, `Evolution API error: ${response.status}`);
  }
  const data = (await response.json()) as { instance?: { state?: string } };
  return { state: data.instance?.state ?? 'unknown' };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/lib/whatsapp/evolution-api.test.ts`
Expected: PASS (all 8 tests).

- [ ] **Step 5: Commit is skipped per user instruction. Move to Task 3.**

---

## Task 3: Rewrite `template-send-builder.ts` for plain text/media rendering

**Files:**
- Modify: `src/lib/whatsapp/template-send-builder.ts` (full rewrite)
- Modify: `src/lib/whatsapp/template-send-builder.test.ts` (full rewrite)

**Interfaces:**
- Consumes: `MessageTemplate` (new shape from Task 1), `extractVariableIndices` from `./template-validators` (unchanged, keep using it).
- Produces: `renderTemplateMessage(template: MessageTemplate, params?: SendTimeParams): RenderedTemplateMessage` used by Task 2's `evolution-api.ts` callers (Task 4, 11, 12, 13) — a plain function, not async, no network call.

```typescript
export interface SendTimeParams {
  body?: string[];
  headerText?: string;
}

export type RenderedTemplateMessage =
  | { kind: 'text'; text: string }
  | { kind: 'image' | 'video' | 'document'; mediaUrl: string; caption: string };
```

- [ ] **Step 1: Write the failing test**

```typescript
// src/lib/whatsapp/template-send-builder.test.ts
import { describe, expect, it } from 'vitest';
import { renderTemplateMessage } from './template-send-builder';
import type { MessageTemplate } from '@/types';

function baseTemplate(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 't1',
    user_id: 'u1',
    account_id: 'a1',
    name: 'welcome',
    category: 'Utility',
    language: 'en_US',
    body_text: 'Hello {{1}}, your order {{2}} shipped.',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('renderTemplateMessage', () => {
  it('substitutes body variables in order', () => {
    const result = renderTemplateMessage(baseTemplate(), { body: ['Ana', '#42'] });
    expect(result).toEqual({ kind: 'text', text: 'Hello Ana, your order #42 shipped.' });
  });

  it('prepends a text header and appends the footer', () => {
    const template = baseTemplate({
      header_type: 'text',
      header_content: 'Order update',
      footer_text: 'Thanks for shopping with us',
    });
    const result = renderTemplateMessage(template, { body: ['Ana', '#42'] });
    expect(result).toEqual({
      kind: 'text',
      text: 'Order update\n\nHello Ana, your order #42 shipped.\n\nThanks for shopping with us',
    });
  });

  it('substitutes a {{1}} text header from headerText', () => {
    const template = baseTemplate({ header_type: 'text', header_content: 'Hi {{1}}!' });
    const result = renderTemplateMessage(template, { body: ['Ana', '#42'], headerText: 'Ana' });
    expect(result.kind).toBe('text');
    expect((result as { text: string }).text.startsWith('Hi Ana!\n\n')).toBe(true);
  });

  it('returns a media render when header_type is image/video/document', () => {
    const template = baseTemplate({
      header_type: 'image',
      header_media_url: 'https://files.example.com/promo.jpg',
      body_text: 'Check this out',
    });
    const result = renderTemplateMessage(template, {});
    expect(result).toEqual({
      kind: 'image',
      mediaUrl: 'https://files.example.com/promo.jpg',
      caption: 'Check this out',
    });
  });

  it('throws when a media header has no header_media_url', () => {
    const template = baseTemplate({ header_type: 'video' });
    expect(() => renderTemplateMessage(template, {})).toThrow(/media/i);
  });

  it('leaves unmatched {{N}} placeholders as-is when no value is supplied', () => {
    const result = renderTemplateMessage(baseTemplate(), {});
    expect(result).toEqual({ kind: 'text', text: 'Hello {{1}}, your order {{2}} shipped.' });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/lib/whatsapp/template-send-builder.test.ts`
Expected: FAIL — old `buildSendComponents`-based file doesn't export `renderTemplateMessage`.

- [ ] **Step 3: Write the implementation**

```typescript
// src/lib/whatsapp/template-send-builder.ts

/**
 * Render a local `message_templates` row into a plain send-ready
 * message for Evolution API — no Meta "components"/approval concept.
 * Body/header {{N}} placeholders are substituted positionally; a
 * missing value leaves the placeholder text untouched rather than
 * throwing, so an under-filled template still sends something
 * legible instead of failing the whole broadcast/automation run.
 */

import type { MessageTemplate } from '@/types';
import { extractVariableIndices } from './template-validators';

export interface SendTimeParams {
  /** Values for body {{1}}, {{2}}, … indexed by variable position. */
  body?: string[];
  /** Value for a TEXT header's {{1}}, when the header has a variable. */
  headerText?: string;
}

export type RenderedTemplateMessage =
  | { kind: 'text'; text: string }
  | { kind: 'image' | 'video' | 'document'; mediaUrl: string; caption: string };

function substitute(text: string, values: string[] | undefined): string {
  if (!values || values.length === 0) return text;
  return text.replace(/\{\{(\d+)\}\}/g, (match, indexStr) => {
    const index = Number(indexStr) - 1;
    return values[index] !== undefined ? values[index] : match;
  });
}

export function renderTemplateMessage(
  template: MessageTemplate,
  params: SendTimeParams = {},
): RenderedTemplateMessage {
  const body = substitute(template.body_text, params.body);

  if (template.header_type === 'image' || template.header_type === 'video' || template.header_type === 'document') {
    if (!template.header_media_url) {
      throw new Error(
        `${template.header_type} header requires header_media_url to be set on the template.`,
      );
    }
    return { kind: template.header_type, mediaUrl: template.header_media_url, caption: body };
  }

  const parts: string[] = [];
  if (template.header_type === 'text' && template.header_content) {
    const headerVarCount = extractVariableIndices(template.header_content).length;
    parts.push(
      headerVarCount > 0 ? substitute(template.header_content, [params.headerText ?? '']) : template.header_content,
    );
  }
  parts.push(body);
  if (template.footer_text) parts.push(template.footer_text);

  return { kind: 'text', text: parts.join('\n\n') };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/lib/whatsapp/template-send-builder.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit is skipped per user instruction. Move to Task 4.**

---

## Task 4: Swap `send-message.ts` to Evolution API

**Files:**
- Modify: `src/lib/whatsapp/send-message.ts`

**Interfaces:**
- Consumes: `sendTextMessage`, `sendMediaMessage`, `sendInteractiveButtons`, `sendInteractiveList` from Task 2's `evolution-api.ts`; `renderTemplateMessage` from Task 3.
- Produces: `sendMessageToConversation` keeps its exact existing exported signature (`SendMessageParams` in, `SendMessageResult` out) — no caller of this function changes.

- [ ] **Step 1: Update the import block (lines 24-31)**

Replace:
```typescript
import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
```
with:
```typescript
import {
  sendTextMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  type MediaKind,
} from '@/lib/whatsapp/evolution-api';
import { renderTemplateMessage } from '@/lib/whatsapp/template-send-builder';
```

- [ ] **Step 2: Rewrite the `attempt` closure (lines 332-396)**

Replace the whole `const attempt = async (phone: string): Promise<string> => { ... }` block with:

```typescript
  const templateParamsTyped = templateMessageParams as
    | { body?: string[]; headerText?: string }
    | undefined;

  const attempt = async (phone: string): Promise<string> => {
    const evoBase = {
      baseUrl: config.base_url,
      instanceName: config.instance_name,
      apiKey: accessToken,
    };
    if (messageType === 'template') {
      // templateRow is looked up by name+language a few lines above this
      // closure (existing code, unchanged) and may be null if the local
      // row was deleted after the caller referenced it by name — fall
      // back to sending contentText verbatim rather than fabricating a
      // fake MessageTemplate to satisfy renderTemplateMessage's type.
      if (!templateRow) {
        const result = await sendTextMessage({ ...evoBase, to: phone, text: contentText ?? '', contextMessageId });
        return result.messageId;
      }
      const rendered = renderTemplateMessage(templateRow, {
        body: templateParamsTyped?.body ?? templateParams,
        headerText: templateParamsTyped?.headerText,
      });
      if (rendered.kind === 'text') {
        const result = await sendTextMessage({ ...evoBase, to: phone, text: rendered.text, contextMessageId });
        return result.messageId;
      }
      const result = await sendMediaMessage({
        ...evoBase,
        to: phone,
        kind: rendered.kind,
        link: rendered.mediaUrl,
        caption: rendered.caption,
        contextMessageId,
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        ...evoBase,
        to: phone,
        kind: messageType as MediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          ...evoBase,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        ...evoBase,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({ ...evoBase, to: phone, text: contentText!, contextMessageId });
    return result.messageId;
  };
```

Note: `templateMessageParams` is typed `unknown` in `SendMessageParams` — the `templateParamsTyped` cast added at the top of the block above (right before the `attempt` closure) is what makes `.body`/`.headerText` accessible without a TypeScript error.

- [ ] **Step 3: Update the two `phoneNumberId`/`whatsapp_config` reads**

`config.phone_number_id` no longer exists (Task 1 renamed it to `instance_name`); confirm no other reference to `config.phone_number_id` remains in this file (the `attempt` rewrite above already removed both call sites). Run: `grep -n "phone_number_id" src/lib/whatsapp/send-message.ts` — expect no matches.

- [ ] **Step 4: Update `send-message.ts`'s existing test file to mock `evolution-api`**

Find the test file (likely `src/lib/whatsapp/send-message.test.ts` or under `src/app/api/whatsapp/send/`) with:

Run: `grep -rl "meta-api" src/lib/whatsapp/*.test.ts src/app/api/whatsapp/send/*.test.ts 2>/dev/null`

For each match, replace `vi.mock('@/lib/whatsapp/meta-api', ...)` (and any `import ... from '@/lib/whatsapp/meta-api'`) with the equivalent mock of `@/lib/whatsapp/evolution-api`, and update any fixture that sets `phone_number_id` on a mocked `whatsapp_config` row to set `instance_name` + `base_url` instead.

- [ ] **Step 5: Run the test suite for this file**

Run: `npx vitest run src/lib/whatsapp/send-message.test.ts` (adjust path to whatever Step 4 found)
Expected: PASS. Fix any remaining reference to `meta-api`/`phone_number_id` surfaced by the failures.

- [ ] **Step 6: Commit is skipped per user instruction. Move to Task 5.**

---

## Task 5: Webhook authentication helper

**Files:**
- Create: `src/lib/whatsapp/evolution-webhook-auth.ts`
- Create: `src/lib/whatsapp/evolution-webhook-auth.test.ts`

**Interfaces:**
- Produces: `verifyEvolutionWebhookToken(providedToken: string | null, storedSecret: string | null): boolean` used by Task 6's webhook route.

- [ ] **Step 1: Write the failing test**

```typescript
// src/lib/whatsapp/evolution-webhook-auth.test.ts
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/lib/whatsapp/evolution-webhook-auth.test.ts`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Write the implementation**

```typescript
// src/lib/whatsapp/evolution-webhook-auth.ts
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
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/lib/whatsapp/evolution-webhook-auth.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit is skipped per user instruction. Move to Task 6.**

---

## Task 6: New inbound webhook route

**Files:**
- Create: `src/app/api/evolution/webhook/route.ts`
- Create: `src/app/api/evolution/webhook/route.test.ts`

**Interfaces:**
- Consumes: `verifyEvolutionWebhookToken` (Task 5), `markAsRead`/nothing else new from `evolution-api.ts`; reuses `findExistingContact`/`isUniqueViolation` from `@/lib/contacts/dedupe`, `reopenClosedConversation` from `@/lib/conversations/reopen`, `runAutomationsForTrigger`, `dispatchInboundToFlows`, `dispatchInboundToAiReply`, `dispatchWebhookEvent` — all unchanged imports from the old webhook route.
- Produces: `POST` handler at `/api/evolution/webhook` (no `GET` — Evolution has no challenge handshake).

**IMPORTANT — verify against your real instance:** Evolution API's webhook JSON shape below (`messages.upsert`, `messages.update`, `connection.update`) matches the commonly-deployed v1/v2 REST surface, but exact field names can drift by Evolution API version/fork. Before relying on this in production, connect your real instance, trigger one inbound message, and check the logged raw payload (Step 6 below adds a `console.log` specifically for this) against the parser's field access paths — adjust field names if your instance differs.

- [ ] **Step 1: Write the failing tests**

```typescript
// src/app/api/evolution/webhook/route.test.ts
import { describe, expect, it, vi, beforeEach } from 'vitest'

const supabaseMocks = vi.hoisted(() => ({
  fromMock: vi.fn(),
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: supabaseMocks.fromMock }),
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: vi.fn().mockResolvedValue(null),
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/conversations/reopen', () => ({ reopenClosedConversation: vi.fn() }))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: vi.fn().mockResolvedValue({ consumed: false }),
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: vi.fn().mockResolvedValue({ consumed: false }),
}))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: vi.fn() }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }))

import { POST } from './route'

function makeSupabaseChain(result: unknown) {
  const chain: Record<string, unknown> = {}
  const methods = ['select', 'insert', 'update', 'eq', 'order', 'limit', 'maybeSingle', 'single']
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain)
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(result)
  chain.single = vi.fn().mockResolvedValue(result)
  return chain
}

describe('POST /api/evolution/webhook', () => {
  beforeEach(() => {
    supabaseMocks.fromMock.mockReset()
  })

  it('rejects a request with a missing or wrong token', async () => {
    supabaseMocks.fromMock.mockReturnValue(
      makeSupabaseChain({ data: { id: 'cfg1', webhook_secret: 'right-token' }, error: null }),
    )
    const req = new Request('https://app.example.com/api/evolution/webhook?token=wrong', {
      method: 'POST',
      body: JSON.stringify({ event: 'connection.update', instance: 'main', data: { state: 'open' } }),
    })
    const res = await POST(req)
    expect(res.status).toBe(401)
  })

  it('accepts a request with the matching token and acks 200', async () => {
    supabaseMocks.fromMock.mockReturnValue(
      makeSupabaseChain({ data: { id: 'cfg1', account_id: 'acc1', webhook_secret: 'right-token' }, error: null }),
    )
    const req = new Request('https://app.example.com/api/evolution/webhook?token=right-token', {
      method: 'POST',
      body: JSON.stringify({ event: 'connection.update', instance: 'main', data: { state: 'open' } }),
    })
    const res = await POST(req)
    expect(res.status).toBe(200)
  })
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/app/api/evolution/webhook/route.test.ts`
Expected: FAIL — route doesn't exist.

- [ ] **Step 3: Write the implementation**

```typescript
// src/app/api/evolution/webhook/route.ts
import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { verifyEvolutionWebhookToken } from '@/lib/whatsapp/evolution-webhook-auth'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'

export const maxDuration = 60

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}

// ------------------------------------------------------------
// Evolution API webhook payload shapes. See the note at the top of
// this plan's Task 6 — verify field names against your own instance.
// ------------------------------------------------------------
interface EvolutionMessageKey {
  remoteJid: string
  fromMe: boolean
  id: string
  participant?: string
}

interface EvolutionMessageContent {
  conversation?: string
  extendedTextMessage?: { text: string; contextInfo?: { stanzaId?: string } }
  imageMessage?: { caption?: string; mimetype?: string }
  videoMessage?: { caption?: string; mimetype?: string }
  documentMessage?: { caption?: string; fileName?: string; mimetype?: string }
  audioMessage?: { mimetype?: string }
  stickerMessage?: { mimetype?: string }
  reactionMessage?: { text?: string; key?: { id?: string } }
  buttonsResponseMessage?: { selectedButtonId?: string; selectedDisplayText?: string }
  listResponseMessage?: {
    singleSelectReply?: { selectedRowId?: string }
    title?: string
  }
  locationMessage?: { degreesLatitude?: number; degreesLongitude?: number; name?: string; address?: string }
}

interface EvolutionUpsertData {
  key: EvolutionMessageKey
  pushName?: string
  message?: EvolutionMessageContent
  messageTimestamp?: number | string
  /** Present when the instance has `webhook_base64: true` configured. */
  base64?: string
}

interface EvolutionUpdateData {
  key: EvolutionMessageKey
  update: { status?: number | string }
}

interface EvolutionConnectionData {
  state: 'open' | 'close' | 'connecting' | string
}

interface EvolutionWebhookBody {
  event: string
  instance: string
  data: unknown
}

export async function POST(request: Request) {
  const { searchParams } = new URL(request.url)
  const token = searchParams.get('token')

  const rawBody = await request.text()
  let body: EvolutionWebhookBody
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { data: config, error: configError } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('instance_name', body.instance)
    .maybeSingle()

  if (configError || !config || !verifyEvolutionWebhookToken(token, config.webhook_secret)) {
    console.warn('[evolution-webhook] rejected request: bad token or unknown instance', body.instance)
    return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
  }

  after(async () => {
    try {
      await processWebhook(body, config)
    } catch (error) {
      console.error('[evolution-webhook] processing failed:', error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function processWebhook(body: EvolutionWebhookBody, config: any) {
  switch (body.event) {
    case 'connection.update': {
      const data = body.data as EvolutionConnectionData
      const status = data.state === 'open' ? 'connected' : 'disconnected'
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({ status, connected_at: status === 'connected' ? new Date().toISOString() : config.connected_at })
        .eq('id', config.id)
      return
    }
    case 'messages.update': {
      await handleStatusUpdate(body.data as EvolutionUpdateData)
      return
    }
    case 'messages.upsert': {
      const data = body.data as EvolutionUpsertData
      if (data.key.fromMe) return // our own sent message, echoed back — ignore
      await processMessage(data, config)
      return
    }
    default:
      // Unhandled event types (e.g. `qrcode.updated`, `presence.update`) are
      // intentionally ignored.
      return
  }
}

// Baileys numeric message-ack status: 0 ERROR, 1 PENDING, 2 SERVER_ACK
// (sent), 3 DELIVERY_ACK (delivered), 4 READ, 5 PLAYED (voice notes).
const BAILEYS_STATUS_MAP: Record<string, string> = {
  '0': 'failed',
  '1': 'sent',
  '2': 'sent',
  '3': 'delivered',
  '4': 'read',
  '5': 'read',
}

function normalizeStatus(raw: number | string | undefined): string | null {
  if (raw === undefined) return null
  const mapped = BAILEYS_STATUS_MAP[String(raw)]
  return mapped ?? (typeof raw === 'string' ? raw.toLowerCase() : null)
}

async function handleStatusUpdate(data: EvolutionUpdateData) {
  const status = normalizeStatus(data.update?.status)
  if (!status) return

  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({ status })
    .eq('message_id', data.key.id)
  if (msgErr) console.error('[evolution-webhook] status update failed:', msgErr)

  const { data: recipient } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', data.key.id)
    .maybeSingle()
  if (recipient) {
    const update: Record<string, unknown> = { status }
    const now = new Date().toISOString()
    if (status === 'delivered') update.delivered_at = now
    if (status === 'read') update.read_at = now
    await supabaseAdmin().from('broadcast_recipients').update(update).eq('id', recipient.id)
  }

  const { data: msgRow } = await supabaseAdmin()
    .from('messages')
    .select('conversation_id, conversations(account_id)')
    .eq('message_id', data.key.id)
    .limit(1)
    .maybeSingle()
  if (msgRow) {
    const conv = msgRow.conversations as { account_id: string } | null
    if (conv?.account_id) {
      await dispatchWebhookEvent(supabaseAdmin(), conv.account_id, 'message.status_updated', {
        whatsapp_message_id: data.key.id,
        conversation_id: msgRow.conversation_id,
        status,
      })
    }
  }
}

function parseMessageContent(data: EvolutionUpsertData): {
  contentText: string | null
  mediaUrl: string | null
  contentType: string
  interactiveReplyId: string | null
} {
  const m = data.message ?? {}
  const asDataUri = (mimetype: string | undefined) =>
    data.base64 ? `data:${mimetype || 'application/octet-stream'};base64,${data.base64}` : null

  if (m.conversation) return { contentText: m.conversation, mediaUrl: null, contentType: 'text', interactiveReplyId: null }
  if (m.extendedTextMessage?.text)
    return { contentText: m.extendedTextMessage.text, mediaUrl: null, contentType: 'text', interactiveReplyId: null }
  if (m.imageMessage)
    return {
      contentText: m.imageMessage.caption || null,
      mediaUrl: asDataUri(m.imageMessage.mimetype),
      contentType: 'image',
      interactiveReplyId: null,
    }
  if (m.videoMessage)
    return {
      contentText: m.videoMessage.caption || null,
      mediaUrl: asDataUri(m.videoMessage.mimetype),
      contentType: 'video',
      interactiveReplyId: null,
    }
  if (m.documentMessage)
    return {
      contentText: m.documentMessage.caption || m.documentMessage.fileName || null,
      mediaUrl: asDataUri(m.documentMessage.mimetype),
      contentType: 'document',
      interactiveReplyId: null,
    }
  if (m.audioMessage)
    return { contentText: null, mediaUrl: asDataUri(m.audioMessage.mimetype), contentType: 'audio', interactiveReplyId: null }
  if (m.stickerMessage)
    return { contentText: null, mediaUrl: asDataUri(m.stickerMessage.mimetype), contentType: 'image', interactiveReplyId: null }
  if (m.locationMessage) {
    const loc = m.locationMessage
    const text = [loc.name, loc.address, `${loc.degreesLatitude},${loc.degreesLongitude}`].filter(Boolean).join(' - ')
    return { contentText: text, mediaUrl: null, contentType: 'location', interactiveReplyId: null }
  }
  if (m.buttonsResponseMessage)
    return {
      contentText: m.buttonsResponseMessage.selectedDisplayText || m.buttonsResponseMessage.selectedButtonId || null,
      mediaUrl: null,
      contentType: 'interactive',
      interactiveReplyId: m.buttonsResponseMessage.selectedButtonId || null,
    }
  if (m.listResponseMessage)
    return {
      contentText: m.listResponseMessage.title || m.listResponseMessage.singleSelectReply?.selectedRowId || null,
      mediaUrl: null,
      contentType: 'interactive',
      interactiveReplyId: m.listResponseMessage.singleSelectReply?.selectedRowId || null,
    }
  return { contentText: '[Unsupported message type]', mediaUrl: null, contentType: 'text', interactiveReplyId: null }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function processMessage(data: EvolutionUpsertData, config: any) {
  // One-time debugging aid for Task 6's Step 6 — remove once your
  // instance's payload shape is confirmed to match the parser above.
  console.log('[evolution-webhook] raw messages.upsert payload:', JSON.stringify(data))

  const accountId = config.account_id as string
  const configOwnerUserId = config.user_id as string
  const senderPhone = normalizePhone(data.key.remoteJid.split('@')[0])
  const contactName = data.pushName || senderPhone

  if (data.message?.reactionMessage) {
    await handleReaction(data, accountId)
    return
  }

  const existingContact = await findExistingContact(supabaseAdmin(), accountId, senderPhone)
  let contactRecord = existingContact
  let contactWasCreated = false
  if (!contactRecord) {
    const { data: newContact, error: createError } = await supabaseAdmin()
      .from('contacts')
      .insert({ account_id: accountId, user_id: configOwnerUserId, phone: senderPhone, name: contactName })
      .select()
      .single()
    if (createError) {
      if (isUniqueViolation(createError)) {
        contactRecord = await findExistingContact(supabaseAdmin(), accountId, senderPhone)
      }
      if (!contactRecord) {
        console.error('[evolution-webhook] error creating contact:', createError)
        return
      }
    } else {
      contactRecord = newContact
      contactWasCreated = true
    }
  }

  const { data: existingConvRows } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactRecord.id)
    .order('created_at', { ascending: true })
    .limit(1)

  let conversation = existingConvRows?.[0] ?? null
  let conversationCreated = false
  if (!conversation) {
    const { data: newConv, error: convCreateError } = await supabaseAdmin()
      .from('conversations')
      .insert({ account_id: accountId, user_id: configOwnerUserId, contact_id: contactRecord.id })
      .select()
      .single()
    if (convCreateError || !newConv) {
      console.error('[evolution-webhook] error creating conversation:', convCreateError)
      return
    }
    conversation = newConv
    conversationCreated = true
  }

  if (conversationCreated) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  const { contentText, mediaUrl, contentType, interactiveReplyId } = parseMessageContent(data)

  const ts = data.messageTimestamp
    ? new Date(Number(data.messageTimestamp) * 1000).toISOString()
    : new Date().toISOString()

  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const { error: msgError } = await supabaseAdmin().from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: contentType,
    content_text: contentText,
    media_url: mediaUrl,
    message_id: data.key.id,
    status: 'delivered',
    created_at: ts,
    interactive_reply_id: interactiveReplyId,
  })
  if (msgError) {
    console.error('[evolution-webhook] error inserting message:', msgError)
    return
  }

  await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: contentText || `[${contentType}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)

  await reopenClosedConversation(supabaseAdmin(), conversation)

  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message: interactiveReplyId
      ? { kind: 'interactive_reply', reply_id: interactiveReplyId, reply_title: contentText ?? '', meta_message_id: data.key.id }
      : { kind: 'text', text: contentText ?? '', meta_message_id: data.key.id },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  const inboundText = contentText ?? ''
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    if (interactiveReplyId) automationTriggers.push('interactive_reply')
  }
  if (contactWasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')

  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[evolution-webhook] automations dispatch failed:', err))
  }

  if (!flowConsumed && !interactiveReplyId && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
    })
  }

  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: data.key.id,
    content_type: contentType,
    text: contentText,
  })
}

async function handleReaction(data: EvolutionUpsertData, accountId: string) {
  const reaction = data.message?.reactionMessage
  if (!reaction?.key?.id) return

  const { data: targetMessage } = await supabaseAdmin()
    .from('messages')
    .select('id, conversation_id')
    .eq('message_id', reaction.key.id)
    .maybeSingle()
  if (!targetMessage) {
    console.warn('[evolution-webhook] reaction target not found:', reaction.key.id)
    return
  }

  const { data: contact } = await supabaseAdmin()
    .from('contacts')
    .select('id')
    .eq('account_id', accountId)
    .eq('phone', normalizePhone(data.key.remoteJid.split('@')[0]))
    .maybeSingle()
  if (!contact) return

  if (!reaction.text) {
    await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetMessage.id)
      .eq('actor_type', 'customer')
      .eq('actor_id', contact.id)
    return
  }

  await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetMessage.id,
        conversation_id: targetMessage.conversation_id,
        actor_type: 'customer',
        actor_id: contact.id,
        emoji: reaction.text,
      },
      { onConflict: 'message_id,actor_type,actor_id' },
    )
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/app/api/evolution/webhook/route.test.ts`
Expected: PASS (2 tests). If a mock isn't wired correctly for the `after()` callback timing, use `await POST(req)` and don't assert on side effects that run inside `after()` in this unit test — those are covered by the manual end-to-end check in Task 16.

- [ ] **Step 5: Commit is skipped per user instruction. Move to Task 7.**

---

## Task 7: Delete Meta-only files

**Files:**
- Delete: `src/lib/whatsapp/meta-api.ts`
- Delete: `src/lib/whatsapp/registration.test.ts`
- Delete: `src/lib/whatsapp/webhook-signature.ts` (and its test if one exists — check `webhook-signature.test.ts`)
- Delete: `src/lib/whatsapp/template-webhook.ts` + `template-webhook.test.ts`
- Delete: `src/lib/whatsapp/template-components.ts` + `template-components.test.ts`
- Delete: `src/lib/whatsapp/template-header-handle.ts` + `template-header-handle.test.ts`
- Delete: `src/lib/whatsapp/template-status-normalize.ts` + `template-status-normalize.test.ts`
- Delete: `src/app/api/whatsapp/webhook/route.ts` (and its test if one exists)
- Delete: `src/app/api/whatsapp/config/verify-registration/route.ts`
- Delete: `src/app/api/whatsapp/templates/submit/route.ts`
- Delete: `src/app/api/whatsapp/templates/sync/route.ts`
- Delete: `src/app/api/whatsapp/templates/[id]/route.ts`
- Delete: `src/app/api/whatsapp/media/[mediaId]/route.ts` (media now arrives inline in the webhook payload — see Task 6 — so there's nothing left to proxy)
- Modify: `src/lib/whatsapp/interactive.ts:24` — `import { INTERACTIVE_LIMITS } from './meta-api'` → `import { INTERACTIVE_LIMITS } from './evolution-api'`
- Modify: `src/lib/media/blob-cache.ts:27` — update the `PROXY_PREFIX` comment (see below); no functional change required (the constant becomes permanently unused going forward, since no future `media_url` will start with it, but leaving it is harmless dead code — do not remove `isProxiedMediaUrl`, other code still calls it defensively for any pre-migration rows).

- [ ] **Step 1: Delete each file listed above**

Run (from repo root):
```bash
rm src/lib/whatsapp/meta-api.ts
rm src/lib/whatsapp/registration.test.ts
rm -f src/lib/whatsapp/webhook-signature.ts src/lib/whatsapp/webhook-signature.test.ts
rm src/lib/whatsapp/template-webhook.ts src/lib/whatsapp/template-webhook.test.ts
rm src/lib/whatsapp/template-components.ts src/lib/whatsapp/template-components.test.ts
rm src/lib/whatsapp/template-header-handle.ts src/lib/whatsapp/template-header-handle.test.ts
rm src/lib/whatsapp/template-status-normalize.ts src/lib/whatsapp/template-status-normalize.test.ts
rm -f src/app/api/whatsapp/webhook/route.ts src/app/api/whatsapp/webhook/route.test.ts
rm src/app/api/whatsapp/config/verify-registration/route.ts
rm src/app/api/whatsapp/templates/submit/route.ts
rm src/app/api/whatsapp/templates/sync/route.ts
rm src/app/api/whatsapp/templates/[id]/route.ts
rm src/app/api/whatsapp/media/[mediaId]/route.ts
```
(Use `rmdir`/leave-empty-dir cleanup as needed if `templates/` and `webhook/`/`media/` become empty directories — empty dirs are harmless in git and don't need explicit removal.)

- [ ] **Step 2: Fix `interactive.ts`'s import**

In `src/lib/whatsapp/interactive.ts:24`, change:
```typescript
import { INTERACTIVE_LIMITS } from './meta-api'
```
to:
```typescript
import { INTERACTIVE_LIMITS } from './evolution-api'
```

- [ ] **Step 3: Update the `blob-cache.ts` comment**

In `src/lib/media/blob-cache.ts:1-24`, replace the file's top comment block's point (1) — which currently describes `/api/whatsapp/media/<mediaId>` as the live inbound path — with a note that this proxy path is legacy (pre-Evolution-API messages only); new inbound media is a `data:` URI or a direct URL stored straight in `media_url` and never matches `PROXY_PREFIX`. This is a comment-only change; do not touch `isProxiedMediaUrl`'s logic.

- [ ] **Step 4: Grep the whole repo for any remaining `meta-api` or `webhook-signature` references**

Run: `grep -rn "whatsapp/meta-api\|whatsapp/webhook-signature" src/`
Expected: no matches once Tasks 4, 11, 12, 13 (which also import `meta-api`) are done. If this task runs before those, matches in `send-message.ts`, `broadcast-core.ts`, `automations/meta-send.ts`, `flows/meta-send.ts`, `app/api/whatsapp/broadcast/route.ts`, `app/api/whatsapp/react/route.ts` are expected and handled by their own tasks — do not fix them here.

- [ ] **Step 5: Run the full test suite to see what's newly broken**

Run: `npx vitest run`
Expected: failures only in files this plan's later tasks (4, 8, 9, 11, 12, 13) still need to touch. Note which test files fail so you can confirm they're all covered by name in this plan; if any surprise failure references a file not in this plan, stop and investigate before continuing.

- [ ] **Step 6: Commit is skipped per user instruction. Move to Task 8.**

---

## Task 8: Rewrite `/api/whatsapp/config` for Evolution credentials

**Files:**
- Modify: `src/app/api/whatsapp/config/route.ts` (full rewrite)

**Interfaces:**
- Consumes: `getConnectionState` from `evolution-api.ts` (Task 2), `encrypt`/`decrypt` from `encryption.ts` (unchanged).
- Produces: same route shape (`GET`/`POST`/`DELETE`) the Settings UI (Task 9) calls, but with Evolution fields.

- [ ] **Step 1: Replace the whole file**

```typescript
// src/app/api/whatsapp/config/route.ts
import { NextResponse } from 'next/server'
import { randomBytes } from 'crypto'
import { createClient } from '@/lib/supabase/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { getConnectionState } from '@/lib/whatsapp/evolution-api'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'

async function resolveAccountId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', userId)
    .maybeSingle()
  if (error || !data?.account_id) return null
  return data.account_id as string
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}

/**
 * GET /api/whatsapp/config
 *
 * Pings the Evolution instance's connection state. Returns 200 in all
 * non-auth cases so the UI can render a message instead of a 500.
 */
export async function GET() {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const accountId = await resolveAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        { connected: false, reason: 'no_account', message: 'Your profile is not linked to an account.' },
        { status: 200 },
      )
    }

    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('base_url, instance_name, access_token')
      .eq('account_id', accountId)
      .maybeSingle()

    if (configError) {
      return NextResponse.json(
        { connected: false, reason: 'db_error', message: 'Failed to fetch configuration' },
        { status: 200 },
      )
    }
    if (!config) {
      return NextResponse.json(
        {
          connected: false,
          reason: 'no_config',
          message: 'No Evolution API configuration saved yet. Fill in the form and click Save Configuration.',
        },
        { status: 200 },
      )
    }

    let apiKey: string
    try {
      apiKey = decrypt(config.access_token)
    } catch {
      return NextResponse.json(
        {
          connected: false,
          reason: 'token_corrupted',
          needs_reset: true,
          message:
            'The stored API key cannot be decrypted with the current ENCRYPTION_KEY. Click "Reset Configuration" below, then re-save.',
        },
        { status: 200 },
      )
    }

    try {
      const { state } = await getConnectionState({
        baseUrl: config.base_url,
        instanceName: config.instance_name,
        apiKey,
      })
      return NextResponse.json({ connected: state === 'open', state })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown Evolution API error'
      return NextResponse.json(
        { connected: false, reason: 'evolution_api_error', message: `Evolution API rejected the request: ${message}` },
        { status: 200 },
      )
    }
  } catch (error) {
    console.error('Error in WhatsApp config GET:', error)
    return NextResponse.json({ connected: false, reason: 'unknown', message: 'Internal server error' }, { status: 500 })
  }
}

/**
 * POST /api/whatsapp/config
 *
 * Saves or updates the Evolution API config for the account. Verifies
 * the connection before saving, encrypts the API key, and generates a
 * webhook_secret on first save (kept stable across updates).
 */
export async function POST(request: Request) {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const accountId = await resolveAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })
    }

    const body = await request.json()
    const { base_url, instance_name, access_token } = body as {
      base_url?: string
      instance_name?: string
      access_token?: string
    }

    if (!base_url || !instance_name || !access_token) {
      return NextResponse.json(
        { error: 'base_url, instance_name and access_token are required' },
        { status: 400 },
      )
    }

    let normalizedBaseUrl: string
    try {
      normalizedBaseUrl = new URL(base_url).toString().replace(/\/+$/, '')
    } catch {
      return NextResponse.json({ error: 'base_url is not a valid URL' }, { status: 400 })
    }

    // Reject if another account already claimed this instance_name —
    // same single-tenant-per-number rationale the Meta version had.
    const { data: claimed } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('instance_name', instance_name)
      .neq('account_id', accountId)
      .maybeSingle()
    if (claimed) {
      return NextResponse.json(
        { error: 'This Evolution API instance is already linked to another account on this deployment.' },
        { status: 409 },
      )
    }

    try {
      await getConnectionState({ baseUrl: normalizedBaseUrl, instanceName: instance_name, apiKey: access_token })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown Evolution API error'
      return NextResponse.json({ error: `Evolution API error: ${message}` }, { status: 400 })
    }

    let encryptedApiKey: string
    try {
      encryptedApiKey = encrypt(access_token)
    } catch {
      return NextResponse.json(
        {
          error:
            'Failed to encrypt the API key. Check that ENCRYPTION_KEY is a valid 64-character hex string in your environment variables.',
        },
        { status: 500 },
      )
    }

    const { data: existing } = await supabase
      .from('whatsapp_config')
      .select('id, webhook_secret')
      .eq('account_id', accountId)
      .maybeSingle()

    const webhookSecret = existing?.webhook_secret ?? randomBytes(24).toString('hex')

    const baseRow = {
      base_url: normalizedBaseUrl,
      instance_name,
      access_token: encryptedApiKey,
      webhook_secret: webhookSecret,
      status: 'connected',
      connected_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }

    if (existing) {
      const { error: updateError } = await supabase.from('whatsapp_config').update(baseRow).eq('account_id', accountId)
      if (updateError) {
        return NextResponse.json({ error: 'Failed to update configuration' }, { status: 500 })
      }
    } else {
      const { error: insertError } = await supabase
        .from('whatsapp_config')
        .insert({ account_id: accountId, user_id: user.id, ...baseRow })
      if (insertError) {
        return NextResponse.json({ error: 'Failed to save configuration' }, { status: 500 })
      }
    }

    return NextResponse.json({ success: true, saved: true, webhook_secret: webhookSecret })
  } catch (error) {
    console.error('Error in WhatsApp config POST:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * DELETE /api/whatsapp/config
 *
 * Removes the account's Evolution API configuration.
 */
export async function DELETE() {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const accountId = await resolveAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })
    }

    const { error: deleteError } = await supabase.from('whatsapp_config').delete().eq('account_id', accountId)
    if (deleteError) {
      return NextResponse.json({ error: 'Failed to delete configuration' }, { status: 500 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error in WhatsApp config DELETE:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
```

- [ ] **Step 2: Update or remove this route's existing test file**

Run: `grep -rl "whatsapp/config" src/app/api/whatsapp/config/*.test.ts 2>/dev/null` — if a test file exists, rewrite its fixtures to POST `{ base_url, instance_name, access_token }` instead of `{ phone_number_id, waba_id, access_token, verify_token, pin }`, and mock `@/lib/whatsapp/evolution-api`'s `getConnectionState` instead of `verifyPhoneNumber`/`registerPhoneNumber`/`subscribeWabaToApp`.

- [ ] **Step 3: Run the route's test**

Run: `npx vitest run src/app/api/whatsapp/config` (adjust to the actual test path found in Step 2)
Expected: PASS.

- [ ] **Step 4: Commit is skipped per user instruction. Move to Task 9.**

---

## Task 9: Rewrite the Settings UI (`whatsapp-config.tsx`)

**Files:**
- Modify: `src/components/settings/whatsapp-config.tsx` (full rewrite)

**Interfaces:**
- Consumes: `GET`/`POST`/`DELETE /api/whatsapp/config` (Task 8); `WhatsAppConfig` type (Task 1).
- Produces: the Settings page's WhatsApp panel — no other component imports this one beyond wherever it's already mounted (grep confirms no signature change needed at the call site since the component still exports `WhatsAppConfig` with zero props).

- [ ] **Step 1: Replace the whole file**

```tsx
'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { toast } from 'sonner';
import { Eye, EyeOff, Copy, CheckCircle2, XCircle, Loader2, Zap, RotateCcw } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { SettingsPanelHead } from './settings-panel-head';
import type { WhatsAppConfig as WhatsAppConfigType } from '@/types';

const MASKED_TOKEN = '••••••••••••••••';

type ConnectionStatus = 'connected' | 'disconnected' | 'unknown';

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const supabase = createClient();
  const { user, accountId, loading: authLoading, profileLoading } = useAuth();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [config, setConfig] = useState<WhatsAppConfigType | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('unknown');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const loadedAccountIdRef = useRef<string | null>(null);

  const [baseUrl, setBaseUrl] = useState('');
  const [instanceName, setInstanceName] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [tokenEdited, setTokenEdited] = useState(false);

  const webhookUrl =
    typeof window !== 'undefined' && config?.webhook_secret
      ? `${window.location.origin}/api/evolution/webhook?token=${config.webhook_secret}`
      : '';

  const fetchConfig = useCallback(async (acctId: string) => {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('whatsapp_config')
        .select('*')
        .eq('account_id', acctId)
        .maybeSingle();
      if (error) console.error('Failed to load config row:', error);

      if (data) {
        setConfig(data);
        setBaseUrl(data.base_url || '');
        setInstanceName(data.instance_name || '');
        setAccessToken(MASKED_TOKEN);
        setTokenEdited(false);
      } else {
        setConfig(null);
        setBaseUrl('');
        setInstanceName('');
        setAccessToken('');
        setTokenEdited(false);
      }

      if (data) {
        try {
          const res = await fetch('/api/whatsapp/config', { method: 'GET' });
          const payload = await res.json();
          if (payload.connected) {
            setConnectionStatus('connected');
            setStatusMessage('');
          } else {
            setConnectionStatus('disconnected');
            setStatusMessage(payload.message || '');
          }
        } catch (err) {
          console.error('Health check failed:', err);
          setConnectionStatus('disconnected');
        }
      } else {
        setConnectionStatus('disconnected');
        setStatusMessage('');
      }
    } catch (err) {
      console.error('fetchConfig error:', err);
      toast.error('Failed to load WhatsApp configuration');
    } finally {
      setLoading(false);
    }
  }, [supabase]);

  useEffect(() => {
    if (authLoading || profileLoading) return;
    if (!user || !accountId) {
      loadedAccountIdRef.current = null;
      setLoading(false);
      return;
    }
    if (loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    fetchConfig(accountId);
  }, [authLoading, profileLoading, user?.id, accountId, fetchConfig]);

  async function handleSave() {
    if (!baseUrl.trim() || !instanceName.trim()) {
      toast.error('Base URL and Instance Name are required');
      return;
    }
    if (!config && (!accessToken.trim() || !tokenEdited)) {
      toast.error('API Key is required for initial setup');
      return;
    }

    try {
      setSaving(true);
      const payload: Record<string, unknown> = {
        base_url: baseUrl.trim(),
        instance_name: instanceName.trim(),
      };
      if (tokenEdited && accessToken !== MASKED_TOKEN && accessToken.trim()) {
        payload.access_token = accessToken.trim();
      } else if (config) {
        toast.error('Please re-enter the API Key to save changes');
        setSaving(false);
        return;
      }

      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to save configuration');
        setSaving(false);
        return;
      }

      toast.success('Evolution API connected.');
      if (accountId) await fetchConfig(accountId);
    } catch (err) {
      console.error('Save error:', err);
      toast.error('Failed to save configuration');
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    try {
      setTesting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'GET' });
      const payload = await res.json();
      if (payload.connected) {
        setConnectionStatus('connected');
        setStatusMessage('');
        toast.success(`Connected (state: ${payload.state})`);
      } else {
        setConnectionStatus('disconnected');
        setStatusMessage(payload.message || '');
        toast.error(payload.message || 'Connection test failed');
      }
    } catch (err) {
      console.error('Test connection error:', err);
      setConnectionStatus('disconnected');
      toast.error('Connection test failed. Check network and try again.');
    } finally {
      setTesting(false);
    }
  }

  async function handleReset() {
    if (!confirm('This will delete the current Evolution API config so you can re-enter it. Continue?')) return;
    try {
      setResetting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to reset configuration');
        return;
      }
      toast.success('Configuration cleared. You can now re-enter your credentials.');
      setConfig(null);
      setBaseUrl('');
      setInstanceName('');
      setAccessToken('');
      setTokenEdited(false);
      setConnectionStatus('disconnected');
      setStatusMessage('');
    } catch (err) {
      console.error('Reset error:', err);
      toast.error('Failed to reset configuration');
    } finally {
      setResetting(false);
    }
  }

  function handleCopyWebhookUrl() {
    navigator.clipboard.writeText(webhookUrl);
    toast.success('Webhook URL copied to clipboard');
  }

  if (loading) {
    return (
      <section className="animate-in fade-in-50 duration-200">
        <SettingsPanelHead title={t('title')} description={t('description')} />
        <div className="flex items-center justify-center py-12">
          <Loader2 className="size-6 animate-spin text-primary" />
        </div>
      </section>
    );
  }

  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <div className="space-y-6 max-w-2xl">
        <Alert className="bg-card border-border">
          <div className="flex items-center gap-2">
            {connectionStatus === 'connected' ? (
              <CheckCircle2 className="size-4 text-primary" />
            ) : (
              <XCircle className="size-4 text-red-500" />
            )}
            <AlertTitle className="text-foreground mb-0">
              {connectionStatus === 'connected' ? 'Connected' : 'Not connected'}
            </AlertTitle>
          </div>
          <AlertDescription className="text-muted-foreground">
            {connectionStatus === 'connected'
              ? 'Your Evolution API instance is connected and events will flow.'
              : statusMessage || 'Fill in your Evolution API credentials below and save.'}
          </AlertDescription>
        </Alert>

        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">Evolution API Credentials</CardTitle>
            <CardDescription className="text-muted-foreground">
              Paste the base URL, instance name, and API key of your self-hosted Evolution API instance.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label className="text-muted-foreground">Base URL</Label>
              <Input
                placeholder="https://evolution.example.com"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">Instance Name</Label>
              <Input
                placeholder="e.g. main"
                value={instanceName}
                onChange={(e) => setInstanceName(e.target.value)}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">API Key</Label>
              <div className="relative">
                <Input
                  type={showToken ? 'text' : 'password'}
                  placeholder="Your Evolution API instance key"
                  value={accessToken}
                  onChange={(e) => {
                    setAccessToken(e.target.value);
                    setTokenEdited(true);
                  }}
                  onFocus={() => {
                    if (accessToken === MASKED_TOKEN) {
                      setAccessToken('');
                      setTokenEdited(true);
                    }
                  }}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowToken(!showToken)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {config && !tokenEdited && (
                <p className="text-xs text-muted-foreground">Saved — leave blank to keep the current key.</p>
              )}
            </div>
          </CardContent>
        </Card>

        {config && (
          <Card>
            <CardHeader>
              <CardTitle className="text-foreground">Webhook URL</CardTitle>
              <CardDescription className="text-muted-foreground">
                Paste this into your Evolution API instance's webhook settings (events: MESSAGES_UPSERT, MESSAGES_UPDATE, CONNECTION_UPDATE).
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex gap-2">
                <Input readOnly value={webhookUrl} className="bg-muted border-border text-muted-foreground font-mono text-sm" />
                <Button
                  variant="outline"
                  size="icon"
                  onClick={handleCopyWebhookUrl}
                  className="shrink-0 border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                >
                  <Copy className="size-4" />
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        <div className="flex flex-wrap gap-3">
          <Button onClick={handleSave} disabled={saving} className="bg-primary hover:bg-primary/90 text-primary-foreground">
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                Saving…
              </>
            ) : (
              'Save Configuration'
            )}
          </Button>
          <Button
            variant="outline"
            onClick={handleTestConnection}
            disabled={testing || !config}
            className="border-border text-muted-foreground hover:text-foreground hover:bg-muted"
          >
            {testing ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                Testing…
              </>
            ) : (
              <>
                <Zap className="size-4" />
                Test Connection
              </>
            )}
          </Button>
          {config && (
            <Button
              variant="outline"
              onClick={handleReset}
              disabled={resetting}
              className="border-red-900 text-red-400 hover:text-red-300 hover:bg-red-950/40"
            >
              {resetting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Resetting…
                </>
              ) : (
                <>
                  <RotateCcw className="size-4" />
                  Reset Configuration
                </>
              )}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
```

- [ ] **Step 2: Update the `Settings.whatsapp` translation namespace**

Grep every locale file for the `Settings.whatsapp` keys the old component used (`phoneNumberId`, `wabaId`, `webhookVerifyToken`, `twoStepPin`, `registered`, `notRegistered`, `verifyWithMeta`, `setupInstructions*`, `step1`..`step4*`, `metaDocs`, etc. — Run: `grep -rn "\"whatsapp\"" src/i18n/messages/*.json` (or wherever locale JSON lives, e.g. `messages/en.json`) to find the file(s), then remove the now-unused keys. No new keys are strictly required since this rewrite uses plain English literals inline rather than `t(...)` for the new copy — if the project's i18n lint requires every string to go through `t()`, instead add matching keys (`title`, `description`, `notConnected`, `connectedDesc`, `baseUrl`, `instanceName`, `apiKey`, `webhookTitle`, `webhookDesc`, `saveConfig`, `testConnection`, `resetConfig`) to each locale file and swap the inline literals in Step 1 for `t('key')` calls.

- [ ] **Step 3: Manually smoke-test in the browser**

Run: `npm run dev`, sign in, go to Settings → WhatsApp. Confirm: the form shows Base URL/Instance Name/API Key fields (no Phone Number ID/WABA ID/PIN), saving with a real (or intentionally wrong, to see the error path) Evolution instance round-trips through `/api/whatsapp/config`, and once saved, the Webhook URL card shows a URL containing `/api/evolution/webhook?token=`.

- [ ] **Step 4: Commit is skipped per user instruction. Move to Task 10.**

---

## Task 10: Swap `/api/whatsapp/react` and delete the media proxy's dangling import

**Files:**
- Modify: `src/app/api/whatsapp/react/route.ts`

- [ ] **Step 1: Update the import and the `sendReactionMessage` call**

Change line 3:
```typescript
import { sendReactionMessage } from '@/lib/whatsapp/meta-api';
```
to:
```typescript
import { sendReactionMessage } from '@/lib/whatsapp/evolution-api';
```

Change the config select (around line 92-96) from:
```typescript
    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
      .single();
```
to:
```typescript
    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('base_url, instance_name, access_token')
      .eq('account_id', accountId)
      .single();
```

Change the `sendReactionMessage` call (around line 109-115) from:
```typescript
      await sendReactionMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: sanitizedPhone,
        targetMessageId: targetMessage.message_id,
        emoji,
      });
```
to:
```typescript
      await sendReactionMessage({
        baseUrl: config.base_url,
        instanceName: config.instance_name,
        apiKey: accessToken,
        to: sanitizedPhone,
        targetMessageId: targetMessage.message_id,
        emoji,
      });
```

- [ ] **Step 2: Run this route's test (if one exists)**

Run: `grep -rl "whatsapp/react" src/app/api/whatsapp/react/*.test.ts 2>/dev/null` then `npx vitest run <path>`.
Expected: PASS after updating any mock of `meta-api` to `evolution-api` and any `phone_number_id` fixture to `base_url`/`instance_name`.

- [ ] **Step 3: Commit is skipped per user instruction. Move to Task 11.**

---

## Task 11: Swap broadcasts (dashboard route + public-API core) to Evolution

**Files:**
- Modify: `src/app/api/whatsapp/broadcast/route.ts`
- Modify: `src/lib/whatsapp/broadcast-core.ts`

**Interfaces:**
- Consumes: `renderTemplateMessage` (Task 3), `sendTextMessage`/`sendMediaMessage` (Task 2).

- [ ] **Step 1: Rewrite the send loop in `src/app/api/whatsapp/broadcast/route.ts`**

Change the import (line 3):
```typescript
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api'
```
to:
```typescript
import { sendTextMessage, sendMediaMessage } from '@/lib/whatsapp/evolution-api'
import { renderTemplateMessage } from '@/lib/whatsapp/template-send-builder'
```

Change the config select (around line 123-127) from `.select('*')` to keep `.select('*')` (fine — the row now has `base_url`/`instance_name` fields; no change needed there since `*` still returns them).

Replace the inner send call (around lines 187-198):
```typescript
        try {
          const result = await sendTemplateMessage({
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: variant,
            templateName: template_name,
            language: template_language || 'en_US',
            template: templateRow ?? undefined,
            messageParams: recipient.messageParams,
            params: recipient.params ?? [],
          })
          sentMessageId = result.messageId
          lastError = null
          break
        } catch (error) {
```
with:
```typescript
        try {
          if (!templateRow) {
            throw new Error(`Template "${template_name}" not found for this account`)
          }
          const rendered = renderTemplateMessage(templateRow, {
            body: recipient.params ?? [],
            headerText: recipient.messageParams?.headerText,
          })
          const evoBase = { baseUrl: config.base_url, instanceName: config.instance_name, apiKey: accessToken }
          const result =
            rendered.kind === 'text'
              ? await sendTextMessage({ ...evoBase, to: variant, text: rendered.text })
              : await sendMediaMessage({ ...evoBase, to: variant, kind: rendered.kind, link: rendered.mediaUrl, caption: rendered.caption })
          sentMessageId = result.messageId
          lastError = null
          break
        } catch (error) {
```

- [ ] **Step 2: Rewrite the send loop in `src/lib/whatsapp/broadcast-core.ts`**

Change the import (line 21):
```typescript
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
```
to:
```typescript
import { sendTextMessage, sendMediaMessage } from '@/lib/whatsapp/evolution-api';
import { renderTemplateMessage } from '@/lib/whatsapp/template-send-builder';
```

Replace the send call inside `deliverBroadcast` (lines 273-286):
```typescript
      try {
        const result = await sendTemplateMessage({
          phoneNumberId: plan.phoneNumberId,
          accessToken: plan.accessToken,
          to: variant,
          templateName: plan.templateName,
          language: plan.templateLanguage,
          template: plan.templateRow ?? undefined,
          params: recipient.params,
        });
        sentMessageId = result.messageId;
        lastError = null;
        break;
      } catch (error) {
```
with:
```typescript
      try {
        if (!plan.templateRow) {
          throw new Error(`Template "${plan.templateName}" not found for this account`);
        }
        const rendered = renderTemplateMessage(plan.templateRow, { body: recipient.params });
        const evoBase = { baseUrl: plan.baseUrl, instanceName: plan.instanceName, apiKey: plan.accessToken };
        const result =
          rendered.kind === 'text'
            ? await sendTextMessage({ ...evoBase, to: variant, text: rendered.text })
            : await sendMediaMessage({ ...evoBase, to: variant, kind: rendered.kind, link: rendered.mediaUrl, caption: rendered.caption });
        sentMessageId = result.messageId;
        lastError = null;
        break;
      } catch (error) {
```

Update the `BroadcastPlan` interface (around lines 65-75) — replace `phoneNumberId: string;` with `baseUrl: string; instanceName: string;` — and update where the plan is built in `createBroadcast` (around lines 236-246) — replace:
```typescript
    phoneNumberId: config.phone_number_id,
```
with:
```typescript
    baseUrl: config.base_url,
    instanceName: config.instance_name,
```

- [ ] **Step 3: Run the broadcast tests**

Run: `npx vitest run src/lib/whatsapp/broadcast-core.test.ts src/app/api/whatsapp/broadcast` (adjust paths to what actually exists — `grep -rl "phone_number_id\|sendTemplateMessage" src/**/*.test.ts` to find every fixture needing the same `phoneNumberId`→`baseUrl`+`instanceName` and mock-import swap)
Expected: PASS after fixing fixtures.

- [ ] **Step 4: Commit is skipped per user instruction. Move to Task 12.**

---

## Task 12: Swap `automations/meta-send.ts` to Evolution

**Files:**
- Modify: `src/lib/automations/meta-send.ts`

- [ ] **Step 1: Update the import (line 1)**

```typescript
import { sendTextMessage, sendTemplateMessage } from '@/lib/whatsapp/meta-api'
```
becomes:
```typescript
import { sendTextMessage } from '@/lib/whatsapp/evolution-api'
import { renderTemplateMessage } from '@/lib/whatsapp/template-send-builder'
```

- [ ] **Step 2: Rewrite the `attempt` closure inside `sendViaMeta` (lines 145-164)**

Replace:
```typescript
  const attempt = async (phone: string): Promise<string> => {
    if (input.kind === 'template') {
      const r = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        templateName: input.templateName,
        language: input.language,
        params: input.params,
      })
      return r.messageId
    }
    const r = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: input.text,
    })
    return r.messageId
  }
```
with:
```typescript
  const attempt = async (phone: string): Promise<string> => {
    const evoBase = { baseUrl: config.base_url, instanceName: config.instance_name, apiKey: accessToken }
    if (input.kind === 'template') {
      const { data: templateRow } = await db
        .from('message_templates')
        .select('*')
        .eq('account_id', input.accountId)
        .eq('name', input.templateName)
        .eq('language', input.language || 'en_US')
        .maybeSingle()
      if (!templateRow) throw new Error(`Template "${input.templateName}" not found for this account`)
      const rendered = renderTemplateMessage(templateRow, { body: input.params })
      const r =
        rendered.kind === 'text'
          ? await sendTextMessage({ ...evoBase, to: phone, text: rendered.text })
          : await (await import('@/lib/whatsapp/evolution-api')).sendMediaMessage({
              ...evoBase,
              to: phone,
              kind: rendered.kind,
              link: rendered.mediaUrl,
              caption: rendered.caption,
            })
      return r.messageId
    }
    const r = await sendTextMessage({ ...evoBase, to: phone, text: input.text })
    return r.messageId
  }
```

Simplify the dynamic `import()` above by adding `sendMediaMessage` to the static import at the top of the file instead — replace Step 1's import with:
```typescript
import { sendTextMessage, sendMediaMessage } from '@/lib/whatsapp/evolution-api'
import { renderTemplateMessage } from '@/lib/whatsapp/template-send-builder'
```
and in the `attempt` rewrite above, replace the dynamic-import line with a direct call:
```typescript
          : await sendMediaMessage({ ...evoBase, to: phone, kind: rendered.kind, link: rendered.mediaUrl, caption: rendered.caption })
```

- [ ] **Step 3: Run this file's tests**

Run: `grep -rl "automations/meta-send\|meta-api" src/lib/automations/*.test.ts` then `npx vitest run <matches>`.
Expected: PASS after updating mocks/fixtures the same way as prior tasks (swap `meta-api` mock for `evolution-api`, `phone_number_id` fixture for `base_url`/`instance_name`).

- [ ] **Step 4: Commit is skipped per user instruction. Move to Task 13.**

---

## Task 13: Swap `flows/meta-send.ts` to Evolution

**Files:**
- Modify: `src/lib/flows/meta-send.ts`

- [ ] **Step 1: Update the import (lines 1-9)**

Replace:
```typescript
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTextMessage,
  type InteractiveButton,
  type InteractiveListSection,
  type MediaKind,
} from '@/lib/whatsapp/meta-api'
```
with:
```typescript
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTextMessage,
  type InteractiveButton,
  type InteractiveListSection,
  type MediaKind,
} from '@/lib/whatsapp/evolution-api'
```

- [ ] **Step 2: Update every `sendXxx({ phoneNumberId: config.phone_number_id, accessToken, ... })` call site in this file**

There are four `attempt`/direct-call sites in this file (inside `engineSendText`, `engineSendMedia`, and `sendInteractiveViaMeta`). For each, replace:
```typescript
      phoneNumberId: config.phone_number_id,
      accessToken,
```
with:
```typescript
      baseUrl: config.base_url,
      instanceName: config.instance_name,
      apiKey: accessToken,
```
Run: `grep -n "phoneNumberId: config.phone_number_id" src/lib/flows/meta-send.ts` before and after to confirm all 4 occurrences are updated (should go from 4 matches to 0).

- [ ] **Step 3: Run this file's tests**

Run: `grep -rl "flows/meta-send\|meta-api" src/lib/flows/*.test.ts` then `npx vitest run <matches>`.
Expected: PASS after the same mock/fixture updates as Task 12.

- [ ] **Step 4: Commit is skipped per user instruction. Move to Task 14.**

---

## Task 14: Simplify `template-manager.tsx` (drop Meta approval workflow + buttons)

**Files:**
- Modify: `src/components/settings/template-manager.tsx`
- Create: `src/app/api/whatsapp/templates/route.ts` (new — local-only create/list; PATCH/DELETE already need a route since Task 7 deleted `[id]/route.ts`)
- Create: `src/app/api/whatsapp/templates/[id]/route.ts` (new — local-only edit/delete, replacing the deleted Meta version)

**Interfaces:**
- Produces: `POST /api/whatsapp/templates` (create), `PATCH /api/whatsapp/templates/[id]` (edit), `DELETE /api/whatsapp/templates/[id]` (delete) — all local `message_templates` CRUD, no outbound Evolution/Meta call.

- [ ] **Step 1: Create the local CRUD routes**

```typescript
// src/app/api/whatsapp/templates/route.ts
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

async function resolveAccountId(supabase: Awaited<ReturnType<typeof createClient>>, userId: string) {
  const { data } = await supabase.from('profiles').select('account_id').eq('user_id', userId).maybeSingle()
  return (data?.account_id as string | undefined) ?? null
}

export async function POST(request: Request) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const accountId = await resolveAccountId(supabase, user.id)
  if (!accountId) return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })

  const payload = await request.json()
  if (!payload.name || !payload.body_text) {
    return NextResponse.json({ error: 'name and body_text are required' }, { status: 400 })
  }

  const { data: row, error } = await supabase
    .from('message_templates')
    .insert({
      account_id: accountId,
      user_id: user.id,
      name: payload.name,
      category: payload.category ?? 'Utility',
      language: payload.language || 'en_US',
      header_type: payload.header_type ?? null,
      header_content: payload.header_content ?? null,
      header_media_url: payload.header_media_url ?? null,
      body_text: payload.body_text,
      footer_text: payload.footer_text ?? null,
      sample_values: payload.sample_values ?? null,
    })
    .select()
    .single()

  if (error) {
    return NextResponse.json({ error: `Failed to create template: ${error.message}` }, { status: 500 })
  }
  return NextResponse.json({ success: true, template: row })
}
```

```typescript
// src/app/api/whatsapp/templates/[id]/route.ts
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function resolveAccountId(supabase: Awaited<ReturnType<typeof createClient>>, userId: string) {
  const { data } = await supabase.from('profiles').select('account_id').eq('user_id', userId).maybeSingle()
  return (data?.account_id as string | undefined) ?? null
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params
  if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid template id.' }, { status: 400 })

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const accountId = await resolveAccountId(supabase, user.id)
  if (!accountId) return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })

  const payload = await request.json()
  if (!payload.body_text) return NextResponse.json({ error: 'body_text is required' }, { status: 400 })

  const { data: row, error } = await supabase
    .from('message_templates')
    .update({
      category: payload.category,
      header_type: payload.header_type ?? null,
      header_content: payload.header_content ?? null,
      header_media_url: payload.header_media_url ?? null,
      body_text: payload.body_text,
      footer_text: payload.footer_text ?? null,
      sample_values: payload.sample_values ?? null,
    })
    .eq('id', id)
    .eq('account_id', accountId)
    .select()
    .single()

  if (error) return NextResponse.json({ error: `Failed to update template: ${error.message}` }, { status: 500 })
  return NextResponse.json({ success: true, template: row })
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params
  if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid template id.' }, { status: 400 })

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const accountId = await resolveAccountId(supabase, user.id)
  if (!accountId) return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })

  const { error } = await supabase.from('message_templates').delete().eq('id', id).eq('account_id', accountId)
  if (error) return NextResponse.json({ error: `Failed to delete template: ${error.message}` }, { status: 500 })
  return NextResponse.json({ success: true })
}
```

- [ ] **Step 2: Trim `template-manager.tsx`**

Make these edits to `src/components/settings/template-manager.tsx`:

1. Remove the `import { templateStatusConfig } from '@/lib/template-status';` line and the `TemplateButton` import from `@/types` (keep `MessageTemplate`, `TemplateSampleValues`).
2. Delete `handleSyncFromMeta` (lines 304-344) and the "Sync from Meta" `Button` in the `SettingsPanelHead`'s `action` prop (lines 491-499), along with the `syncing` state (line 136).
3. Delete the `buttons: TemplateButton[]` field from `TemplateFormData` (line 77) and `emptyForm` (line 91), the `emptyButton`/`updateButton`/`changeButtonType`/`removeButton`/`addButton` functions (lines 114-125, 384-448), and the entire "Buttons" form section JSX block (lines 908-1053) — Evolution API has no equivalent to Meta template buttons, so this UI would be misleading.
4. In `openEdit` (lines 236-252), remove the `buttons: template.buttons ?? [],` line.
5. In `buildSubmitPayload` (renamed `buildTemplatePayload`, lines 208-234), remove nothing else — it already builds the same fields the new routes accept.
6. Rewrite `handleSubmit` (lines 260-302) to call the new routes:
```typescript
  async function handleSave() {
    try {
      setSubmitting(true);
      const isEdit = editingId !== null;
      const url = isEdit ? `/api/whatsapp/templates/${editingId}` : '/api/whatsapp/templates';
      const res = await fetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildTemplatePayload()),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || `${isEdit ? 'Update' : 'Create'} failed (HTTP ${res.status})`);
      }
      if (user) await fetchTemplates(user.id);
      toast.success(isEdit ? t('toastSubmitEditSuccess') : t('toastSubmitNewSuccess'));
      setDialogOpen(false);
      setForm(emptyForm);
      setEditingId(null);
    } catch (err) {
      console.error('Save error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
    } finally {
      setSubmitting(false);
    }
  }
```
   (Rename every call site of `handleSubmit` to `handleSave`, and every reference to `buildSubmitPayload` to `buildTemplatePayload`.)
7. Remove the Authentication-category warning block (lines 653-658) and the `disabled={submitting || form.category === 'Authentication'}` guard on the save button (line 1066) — just `disabled={submitting}`.
8. Remove the status badge (`templateStatusConfig`/`status.classes`/`status.label`, lines 519-521, 533-535), the `quality_score` `<span>` (lines 541-554), the `rejection_reason`/`submission_error` alert block (lines 564-571), and the status-gated Edit/Resubmit buttons (lines 573-599) — replace with a single always-visible Edit button:
```tsx
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => openEdit(template)}
                      title={t('editTitle')}
                      aria-label={t('editLabel')}
                      className="text-muted-foreground hover:text-primary hover:bg-primary/10 h-8 px-2"
                    >
                      <Pencil className="size-3.5" />
                      {t('edit')}
                    </Button>
```
9. Simplify the delete-confirm dialog description (lines 1096-1100) to a single message (no more `meta_template_id` branching):
```tsx
              {t('deleteLocalDesc', { name: templateToDelete?.name || '' })}
```
10. Remove the now-unused `RefreshCw`, `RotateCcw`, `AlertCircle` icon imports if no longer referenced anywhere else in the file (re-check after the above deletions — `AlertCircle` may still be used by the header-image-too-large toast path; keep only what's still referenced).

- [ ] **Step 3: Manually smoke-test**

Run: `npm run dev`, go to Settings → Templates. Confirm: no "Sync from Meta" button, creating/editing a template works without Meta calls, no status/quality/rejection UI, no Buttons section, delete works.

- [ ] **Step 4: Commit is skipped per user instruction. Move to Task 15.**

---

## Task 15: Clean up environment variables

**Files:**
- Modify: `.env.local.example`

- [ ] **Step 1: Remove the Meta-only env var blocks**

Delete the `META_APP_SECRET` block (lines 27-30, moved from REQUIRED), the `META_APP_ID` block (lines 84-90), and the `WHATSAPP_TEMPLATES_DRY_RUN` block (lines 92-96). Keep `ENCRYPTION_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_LOCALE`, `ALLOWED_INVITE_HOSTS`, `AUTOMATION_CRON_SECRET`, and the AI-reply section untouched.

- [ ] **Step 2: Grep the codebase for any remaining reference to the removed env vars**

Run: `grep -rn "META_APP_SECRET\|META_APP_ID\|WHATSAPP_TEMPLATES_DRY_RUN" src/`
Expected: no matches (Task 7 already deleted `webhook-signature.ts`, `template-header-handle.ts`, and the `templates/[id]/route.ts`'s `isDryRun()` — those were the only readers).

- [ ] **Step 3: Commit is skipped per user instruction. Move to Task 16.**

---

## Task 16: Full-repo verification pass

**Files:** none (verification only)

- [ ] **Step 1: Grep for any leftover Meta-specific references**

Run: `grep -rln "phone_number_id\|waba_id\|meta-api\|verify_token\|META_APP" src/ supabase/`
Expected: no matches. Fix any stragglers found (most likely a stale comment or an untouched test fixture) before proceeding.

- [ ] **Step 2: Type-check the whole project**

Run: `npx tsc --noEmit`
Expected: no errors. Fix any type errors surfaced by the `MessageTemplate`/`WhatsAppConfig` shape changes (Task 1) that weren't caught by the targeted tasks above.

- [ ] **Step 3: Run the full test suite**

Run: `npx vitest run`
Expected: all tests pass.

- [ ] **Step 4: Manual end-to-end check against the real Evolution API instance**

1. In Settings → WhatsApp, save real Base URL / Instance Name / API Key; confirm "Connected" status.
2. Copy the webhook URL and paste it into the Evolution instance's webhook config (enable `MESSAGES_UPSERT`, `MESSAGES_UPDATE`, `CONNECTION_UPDATE`; enable `webhook_base64` if you want inbound media inlined as `data:` URIs).
3. Send a WhatsApp text message to the connected number from another phone; confirm it appears in the Inbox within a few seconds.
4. Check the server logs for the `console.log('[evolution-webhook] raw messages.upsert payload:', ...)` line added in Task 6 — confirm the parser's field paths (`data.message.conversation`, `data.key.remoteJid`, etc.) match what your instance actually sent. Adjust `parseMessageContent`/`processMessage` in `src/app/api/evolution/webhook/route.ts` if any field name differs, then remove that debug `console.log` once confirmed.
5. Send an image from the other phone; confirm it renders in the Inbox (as a `data:` URI `<img src>` if `webhook_base64` is on).
6. Reply from the Inbox with text, then an image; confirm both arrive on the real phone.
7. Trigger a keyword-match Automation and a Flow entry point from the other phone; confirm both still fire.
8. Send a broadcast using a saved template; confirm it's delivered as a plain WhatsApp message (with variables substituted) and the broadcast's sent/delivered/read counts update as status webhooks arrive.

- [ ] **Step 5: Report back to the user** — implementation complete; nothing is committed per their instruction. Summarize what changed and flag the webhook payload-shape caveat from Task 6 as the one thing that needs confirming against their live instance.
