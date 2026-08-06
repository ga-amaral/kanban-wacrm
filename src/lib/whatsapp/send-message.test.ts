import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendMessageToConversation,
  SendMessageError,
  type SendMessageParams,
} from './send-message';

// A db that explodes if touched — these tests cover the param
// validation that MUST short-circuit before any query runs.
function noDb(): SupabaseClient {
  return {
    from() {
      throw new Error('db should not be queried for invalid params');
    },
  } as unknown as SupabaseClient;
}

async function expectSendError(
  params: SendMessageParams,
  status: number,
  messageMatch?: RegExp
) {
  await expect(
    sendMessageToConversation(noDb(), 'acct-1', params)
  ).rejects.toBeInstanceOf(SendMessageError);
  await sendMessageToConversation(noDb(), 'acct-1', params).catch(
    (e: SendMessageError) => {
      expect(e.status).toBe(status);
      if (messageMatch) expect(e.message).toMatch(messageMatch);
    }
  );
}

describe('sendMessageToConversation — param validation (pre-DB)', () => {
  const base = { conversationId: 'cv-1' };

  it('requires conversation_id and message_type', async () => {
    await expectSendError({ conversationId: '', messageType: 'text' }, 400);
    await expectSendError({ conversationId: 'cv-1', messageType: '' }, 400);
  });

  it('rejects an unsupported message_type', async () => {
    await expectSendError(
      { ...base, messageType: 'carrier-pigeon' },
      400,
      /Unsupported message_type/
    );
  });

  it('requires content_text for text messages', async () => {
    await expectSendError(
      { ...base, messageType: 'text' },
      400,
      /content_text is required/
    );
  });

  it('requires template_name for template messages', async () => {
    await expectSendError(
      { ...base, messageType: 'template' },
      400,
      /template_name is required/
    );
  });

  it('requires media_url for media kinds', async () => {
    for (const kind of ['image', 'video', 'document', 'audio']) {
      await expectSendError(
        { ...base, messageType: kind },
        400,
        /media_url is required/
      );
    }
  });

  it('rejects an over-long media caption (non-audio)', async () => {
    await expectSendError(
      {
        ...base,
        messageType: 'image',
        mediaUrl: 'https://x/y.jpg',
        contentText: 'a'.repeat(1025),
      },
      400,
      /1024-character limit/
    );
  });

  it('requires a valid interactive payload for interactive messages', async () => {
    // Missing payload entirely.
    await expectSendError(
      { ...base, messageType: 'interactive' },
      400,
      /payload is required/
    );
    // Too many buttons.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
            { id: 'd', title: 'D' },
          ],
        },
      },
      400,
      /at most 3 buttons/
    );
    // Over-long button title.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'x'.repeat(21) }],
        },
      },
      400,
      /20-character limit/
    );
  });

  it('allows a long "caption" on audio (audio carries none) — so it reaches the DB', async () => {
    // Audio is exempt from the caption cap, so validation passes and we
    // proceed to the conversation lookup — proven by the stub throwing.
    const spy = vi.fn(() => {
      throw new Error('reached DB');
    });
    const db = { from: spy } as unknown as SupabaseClient;
    await expect(
      sendMessageToConversation(db, 'acct-1', {
        ...base,
        messageType: 'audio',
        mediaUrl: 'https://x/y.ogg',
        contentText: 'a'.repeat(2000),
      })
    ).rejects.toThrow('reached DB');
    expect(spy).toHaveBeenCalledWith('conversations');
  });
});

describe('sendMessageToConversation — template send with a missing local row', () => {
  it('throws template_not_found instead of silently sending an empty text message', async () => {
    // Regression test for the final-review finding: when the local
    // message_templates row can't be found by name+language, the send
    // core used to fall back to sendTextMessage with contentText ?? ''
    // — silently sending (and persisting as "sent") an empty message.
    const sendTextMessage = vi.fn(async () => ({ messageId: 'wamid-should-not-be-called' }));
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
    const { sendMessageToConversation: send, SendMessageError: Err } = await import(
      './send-message'
    );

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
          case 'message_templates':
            return { data: null, error: null }; // row not found
          default:
            return { data: null, error: null };
        }
      };
      b.single = vi.fn(() => Promise.resolve(result()));
      b.maybeSingle = vi.fn(() => Promise.resolve(result()));
      return b;
    }
    const db = { from: vi.fn((t: string) => builder(t)) } as unknown as SupabaseClient;

    await expect(
      send(db, 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'missing_template',
        templateLanguage: 'en_US',
      })
    ).rejects.toMatchObject({
      name: 'SendMessageError',
      code: 'template_not_found',
      status: 400,
    });
    await expect(
      send(db, 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'missing_template',
        templateLanguage: 'en_US',
      })
    ).rejects.toBeInstanceOf(Err);
    expect(sendTextMessage).not.toHaveBeenCalled();
    vi.doUnmock('@/lib/whatsapp/evolution-api');
    vi.doUnmock('@/lib/whatsapp/encryption');
    vi.doUnmock('@/lib/flows/admin-client');
    vi.resetModules();
  });
});

describe('SendMessageError', () => {
  it('carries a machine code and an HTTP status', () => {
    const e = new SendMessageError('meta_error', 'boom', 502);
    expect(e.code).toBe('meta_error');
    expect(e.status).toBe(502);
    expect(e).toBeInstanceOf(Error);
  });
});

describe('sendMessageToConversation — senderName prefix on plain text', () => {
  function mockDb(messageInserts?: Record<string, unknown>[]) {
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
      b.insert = vi.fn((payload: Record<string, unknown>) => {
        if (table === 'messages' && messageInserts) messageInserts.push(payload);
        return chain();
      });
      b.single = vi.fn(() => Promise.resolve(result()));
      b.maybeSingle = vi.fn(() => Promise.resolve(result()));
      return b;
    }
    return { from: vi.fn((t: string) => builder(t)) } as unknown as SupabaseClient;
  }

  async function sendAndCaptureText(
    senderName: string | null | undefined,
    messageInserts?: Record<string, unknown>[]
  ) {
    const sendTextMessage = vi.fn(async (_args: { text: string }) => ({
      messageId: 'wamid-1',
    }));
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

    await send(mockDb(messageInserts), 'acct-1', {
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
    const messageInserts: Record<string, unknown>[] = [];
    const text = await sendAndCaptureText('Gabriel Amaral', messageInserts);
    expect(text).toBe('*Gabriel Amaral:*\nOlá seja bem vindo');
    // The prefix is only applied to the outbound WhatsApp payload — the
    // persisted `messages.content_text` row must keep the original text.
    expect(messageInserts[0]?.content_text).toBe('Olá seja bem vindo');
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
