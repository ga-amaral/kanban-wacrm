import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  validateBody,
  validateFooter,
  validateHeader,
} from '@/lib/whatsapp/template-validators'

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

  let payload: Record<string, unknown>
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  if (!payload.body_text) return NextResponse.json({ error: 'body_text is required' }, { status: 400 })

  // Validate at save time — see POST route for why (avoids a
  // header-media-URL crash surfacing later, per-recipient, at send time).
  try {
    validateBody(payload.body_text as string)
    validateFooter(payload.footer_text as string | undefined)
    validateHeader({
      header_type: payload.header_type as 'text' | 'image' | 'video' | 'document' | undefined,
      header_content: payload.header_content as string | undefined,
      header_media_url: payload.header_media_url as string | undefined,
    })
  } catch (validationError) {
    const message = validationError instanceof Error ? validationError.message : 'Invalid template.'
    return NextResponse.json({ error: message }, { status: 400 })
  }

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
