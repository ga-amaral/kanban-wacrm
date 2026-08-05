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
