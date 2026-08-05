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
