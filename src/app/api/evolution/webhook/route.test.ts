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
import { findExistingContact } from '@/lib/contacts/dedupe'

function makeSupabaseChain(result: unknown) {
  const chain: Record<string, unknown> = {}
  const methods = ['select', 'insert', 'update', 'delete', 'upsert', 'eq', 'in', 'order', 'limit', 'maybeSingle', 'single']
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain)
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(result)
  chain.single = vi.fn().mockResolvedValue(result)
  // `limit()` is the last call in some chains that are awaited directly
  // (no `.maybeSingle()`/`.single()` afterwards, e.g. `flagBroadcastReplyIfAny`'s
  // broadcast_recipients lookup) — make the chain itself thenable so
  // `await ....limit(1)` resolves to `result` in that case too.
  chain.then = (resolve: (value: unknown) => void) => resolve(result)
  return chain
}

/**
 * Routes `supabaseMocks.fromMock` calls to a per-table chain so a single
 * test can mock distinct results for e.g. `messages` vs `broadcast_recipients`.
 * Tables not present in `tables` fall back to an empty-result chain.
 */
function routeSupabaseByTable(tables: Record<string, unknown>) {
  supabaseMocks.fromMock.mockImplementation((table: string) => {
    if (table in tables) return makeSupabaseChain(tables[table])
    return makeSupabaseChain({ data: null, error: null })
  })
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

  it('refuses a backward broadcast_recipients status transition (failed after delivered)', async () => {
    const brUpdateSpy = vi.fn().mockReturnThis()
    const brChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'rec1', status: 'delivered' }, error: null }),
      update: brUpdateSpy,
    }

    supabaseMocks.fromMock.mockImplementation((table: string) => {
      if (table === 'whatsapp_config') {
        return makeSupabaseChain({
          data: { id: 'cfg1', account_id: 'acc1', user_id: 'user1', webhook_secret: 'right-token' },
          error: null,
        })
      }
      if (table === 'broadcast_recipients') return brChain
      // 'messages' status mirror + status-updated lookup — no error, no matched row.
      return makeSupabaseChain({ data: null, error: null })
    })

    const req = new Request('https://app.example.com/api/evolution/webhook?token=right-token', {
      method: 'POST',
      body: JSON.stringify({
        event: 'messages.update',
        instance: 'main',
        data: {
          key: { id: 'wamid.1', remoteJid: '5511999999999@s.whatsapp.net', fromMe: false },
          update: { status: '0' }, // Baileys ERROR ack -> 'failed'
        },
      }),
    })
    const res = await POST(req)
    expect(res.status).toBe(200)

    // `after()` isn't available outside a real Next request; the route
    // falls back to fire-and-forget processing, so give it a tick to run.
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(brUpdateSpy).not.toHaveBeenCalled()
  })

  it('sets reply_to_message_id when extendedTextMessage.contextInfo.stanzaId resolves to a known parent message', async () => {
    const messagesChain = makeSupabaseChain({ data: { id: 'parent-msg-1' }, error: null })

    supabaseMocks.fromMock.mockImplementation((table: string) => {
      if (table === 'whatsapp_config') {
        return makeSupabaseChain({
          data: { id: 'cfg1', account_id: 'acc1', user_id: 'user1', webhook_secret: 'right-token' },
          error: null,
        })
      }
      if (table === 'conversations') {
        return makeSupabaseChain({ data: [{ id: 'conv1', unread_count: 0 }], error: null })
      }
      if (table === 'messages') return messagesChain
      return makeSupabaseChain({ data: null, error: null })
    })

    vi.mocked(findExistingContact).mockResolvedValueOnce({ id: 'contact1', phone: '5511999999999', name: 'John' })

    const req = new Request('https://app.example.com/api/evolution/webhook?token=right-token', {
      method: 'POST',
      body: JSON.stringify({
        event: 'messages.upsert',
        instance: 'main',
        data: {
          key: { id: 'wamid.reply1', remoteJid: '5511999999999@s.whatsapp.net', fromMe: false },
          pushName: 'John',
          message: {
            extendedTextMessage: { text: 'Thanks!', contextInfo: { stanzaId: 'wamid.parent' } },
          },
          messageTimestamp: 1700000000,
        },
      }),
    })
    const res = await POST(req)
    expect(res.status).toBe(200)

    await new Promise((resolve) => setTimeout(resolve, 10))

    const insertCall = (messagesChain.insert as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => (call[0] as { message_id?: string })?.message_id === 'wamid.reply1',
    )
    expect(insertCall).toBeTruthy()
    expect((insertCall![0] as { reply_to_message_id?: string }).reply_to_message_id).toBe('parent-msg-1')
  })
})
