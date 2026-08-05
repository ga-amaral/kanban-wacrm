import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Final-review fix: the POST /api/whatsapp/templates route only checked that
// `name`/`body_text` were non-empty, so a template saved with header_type
// 'image' and no header_media_url passed silently — then crashed every later
// send inside renderTemplateMessage with an opaque per-recipient failure.
// These tests cover the validation now wired in ahead of the insert, plus
// the malformed-JSON-body hardening.
// ---------------------------------------------------------------------------

const inserts: Array<Record<string, unknown>> = []

function makeSupabaseMock() {
  function builder(table: string) {
    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq']) b[m] = vi.fn(chain)
    b.maybeSingle = vi.fn(() =>
      Promise.resolve(
        table === 'profiles'
          ? { data: { account_id: 'acct-1' }, error: null }
          : { data: null, error: null }
      )
    )
    b.insert = vi.fn((payload: Record<string, unknown>) => {
      inserts.push(payload)
      return b
    })
    b.single = vi.fn(() =>
      Promise.resolve({ data: { id: 'tmpl-1', ...inserts[inserts.length - 1] }, error: null })
    )
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

import { POST } from './route'

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/whatsapp/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )
}

describe('POST /api/whatsapp/templates — validation', () => {
  beforeEach(() => {
    inserts.length = 0
    supabaseMock = makeSupabaseMock()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('400s on a malformed JSON body instead of throwing', async () => {
    const res = await post('{not json')
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toMatch(/invalid json/i)
    expect(inserts).toHaveLength(0)
  })

  it('rejects an image header with no header_media_url before saving', async () => {
    const res = await post({
      name: 'promo',
      body_text: 'Hello {{1}}',
      header_type: 'image',
    })
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toMatch(/header_media_url/i)
    expect(inserts).toHaveLength(0)
  })

  it('saves a valid template', async () => {
    const res = await post({
      name: 'promo',
      body_text: 'Hello {{1}}',
    })
    expect(res.status).toBe(200)
    expect(inserts).toHaveLength(1)
  })
})
