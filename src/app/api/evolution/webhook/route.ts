import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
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

  const runProcessing = async () => {
    try {
      await processWebhook(body, config)
    } catch (error) {
      console.error('[evolution-webhook] processing failed:', error)
    }
  }

  try {
    after(runProcessing)
  } catch (err) {
    // `after()` requires Next's request-scoped context (an AsyncLocalStorage
    // populated by the framework's request handler). That context doesn't
    // exist when this route is invoked directly — e.g. this file's own
    // Vitest unit tests call `POST(req)` with a plain `Request`, with no
    // Next server around it. Fall back to fire-and-forget processing so
    // the 200 is still returned immediately in that case; in production,
    // inside a real request, the `try` above always succeeds and `after()`
    // handles it instead. Logged so a genuinely unexpected production
    // failure of `after()` is visible rather than silently swallowed.
    console.warn(
      '[evolution-webhook] after() unavailable, falling back to fire-and-forget:',
      err instanceof Error ? err.message : err,
    )
    void runProcessing()
  }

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

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once the
// recipient has been delivered, read, or replied, a later "failed"
// status event is refused.
const RECIPIENT_STATUS_LADDER = ['pending', 'sent', 'delivered', 'read', 'replied'] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent'
  }
  if (current === 'failed') {
    return false // failed is terminal
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false // unknown incoming status
  if (ci < 0) return true // unknown current — accept anything on the ladder
  return ii > ci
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
  if (recipient && isValidStatusTransition(recipient.status, status)) {
    const update: Record<string, unknown> = { status }
    const now = new Date().toISOString()
    if (status === 'sent') update.sent_at = now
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

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('[evolution-webhook] error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('[evolution-webhook] flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve an Evolution/Baileys-side message_id into the matching
 * internal UUID, scoped to one conversation. Returns null when we
 * never received the parent (e.g. a swipe-reply to a message older
 * than this CRM install).
 */
async function lookupInternalIdByMetaId(metaId: string, conversationId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[evolution-webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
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
  if (contactRecord && contactName && contactName !== contactRecord.name) {
    await supabaseAdmin()
      .from('contacts')
      .update({ name: contactName, updated_at: new Date().toISOString() })
      .eq('id', contactRecord.id)
    contactRecord = { ...contactRecord, name: contactName }
  }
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
  // Unreachable in practice — every path above either returns or sets
  // contactRecord to a non-null value — but TS can't prove that across
  // the `any`-typed Supabase reassignments above, so this keeps the
  // rest of the function's `contactRecord.id`/`.unread_count` accesses
  // type-safe without a non-null assertion on every use.
  if (!contactRecord) return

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

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  // `extendedTextMessage.contextInfo.stanzaId` is Evolution/Baileys'
  // equivalent of Meta's `message.context.id`.
  const stanzaId = data.message?.extendedTextMessage?.contextInfo?.stanzaId
  let replyToInternalId: string | null = null
  if (stanzaId) {
    replyToInternalId = await lookupInternalIdByMetaId(stanzaId, conversation.id)
    if (!replyToInternalId) {
      console.warn('[evolution-webhook] reply context parent not found:', stanzaId)
    }
  }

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
    reply_to_message_id: replyToInternalId,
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

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger on broadcast_recipients).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id)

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
