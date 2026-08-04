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
