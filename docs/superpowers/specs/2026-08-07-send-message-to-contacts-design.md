# Send message to contacts — design

## Problem

There's no quick way to message a contact right after adding/importing them without
first opening the contact detail sheet. There's also no fast way to message several
recently-added contacts at once without going through the full Broadcast wizard
(template → audience → personalize → schedule).

WhatsApp's 24h session rule means any first-contact (or stale) conversation must be
opened with an approved template — free text isn't allowed. The app already has this
plumbing:

- `POST /api/whatsapp/send` accepts either `conversation_id` or `contact_id`. The
  `contact_id` path find-or-creates the conversation, so it already supports
  "message a contact with no conversation yet."
- `TemplatePicker` (`src/components/inbox/template-picker.tsx`) already handles
  picking an approved template and collecting body/header variable values.
- `contact-detail-view.tsx` already wires these together for a single contact via its
  "Send template" button.
- The Broadcast wizard (`/broadcasts/new`) already handles bulk template sends with
  audience selection, personalization, and scheduling.

This feature adds two thin entry points on top of what already exists — it does not
add new backend routes or duplicate the send logic.

## Scope

1. **Per-row shortcut** — send a template to one contact directly from the contacts
   table, without opening the detail sheet.
2. **Bulk quick-send** — send the same template to all currently-selected contacts
   (the existing page-scoped bulk selection used by bulk delete), immediately, no
   wizard/scheduling.

Both live entirely in `src/app/(dashboard)/contacts/page.tsx`. No new API routes. The
Broadcast wizard is untouched and remains the answer for audiences defined by
tags/custom fields/CSV, scheduling, or per-contact personalization.

## Design

### Per-row shortcut

Add a "Send message" item to each row's existing `DropdownMenuMenu` (⋮), above
"Edit". Icon: `MessageCircle` (matches nothing else in that menu, distinct from
`LayoutTemplate` used in the detail view so the two entry points don't look
identical — reads clearly as "message" at a glance).

Clicking it stores the target contact and opens the existing `TemplatePicker` in
single-contact mode. On `onSelect(template, values)`, POST to `/api/whatsapp/send`
with `contact_id` — the same payload shape `contact-detail-view.tsx` already sends.
On success: toast success (reuse `toastTemplateSent` copy). On failure: toast error
with the server's message.

Gated behind the existing `canEdit` (`useCan('send-messages')`) via `GatedButton`
pattern already used for other row actions on this page — same gate as Edit/Delete.

### Bulk quick-send

Add a "Send message" button to the existing bulk-action bar (next to "Clear
selection" / "Delete selected"), visible whenever `selected.size > 0`. Same
`GatedButton` gate as bulk delete (`gateReason="send messages"`).

Clicking opens the same `TemplatePicker`, now in bulk mode. On `onSelect`, the page:

1. Snapshots the selected contact IDs (selection must not change mid-send; the
   picker dialog already blocks other interaction).
2. Sends `POST /api/whatsapp/send` with `contact_id` sequentially, one contact at a
   time, awaiting each response before starting the next. Sequential (not
   `Promise.all`) because the send route enforces a 60-req/min per-user rate limit
   (`RATE_LIMITS.send`) — bursting past it would just turn into visible failures for
   no benefit at this scale.
3. Shows inline progress on the button/dialog area: "Sending 3 of 12…".
4. On completion, toasts a one-line summary: "10 sent, 2 failed" (or "12 sent" if
   all succeeded). Failures are per-contact HTTP errors from the send route
   (e.g. template rejected, contact deleted mid-send) — they don't abort the
   remaining sends.
5. Clears the selection on completion (mirrors bulk delete's post-action behavior).

**Personalization limitation (explicitly accepted):** if the chosen template has
`{{1}}`/header variables, `TemplatePicker` collects one set of values up front and
the same literal values are sent to every selected contact — there is no per-contact
variable substitution (e.g. no auto-fill of each contact's name) in this quick-send
path. Anyone who needs per-recipient personalization already has the Broadcast
wizard's "Personalize" step for that. This is a deliberate scope cut to keep the
quick-send dialog a single, no-wizard interaction.

### Shared plumbing

Both entry points reuse:
- `TemplatePicker` as-is (no prop changes needed — it already just returns
  `(template, values)` to its caller).
- The exact `/api/whatsapp/send` request shape already used by
  `contact-detail-view.tsx`'s `handleSendTemplate` (`message_type: 'template'`,
  `template_name`, `template_language`, `template_message_params`,
  `template_params`, `contact_id`).

No new component is introduced for "sending state" — the page tracks a small bit of
local state (`messageTargetContact: Contact | null` for single-send,
`bulkSending: { done: number; total: number } | null` for bulk) alongside the
existing `templatePickerOpen`-style boolean.

### i18n

New keys added under `Contacts.page` in `messages/en.json` and `messages/ko.json`
(matching the existing key style in that namespace):
- `sendMessageAction` — row dropdown item label ("Send message")
- `sendMessageSelected` — bulk bar button label ("Send message")
- `toastBulkSendProgress` — optional, or handled as plain interpolated string
- `toastBulkSendResult` — "{sent} sent, {failed} failed" / "{sent} sent" variants
- `toastSendFailed` — single-send failure toast

Reuse existing `Inbox.templatePicker` keys as-is (no changes needed there).

## Error handling

- Single send: any failure (network, 4xx from `/api/whatsapp/send`, e.g.
  "WhatsApp not configured") surfaces as a toast with the server's `error` message,
  matching `contact-detail-view.tsx`'s existing pattern.
- Bulk send: a failure on one contact does not stop the loop; it's tallied into the
  failure count. If literally every send fails (e.g. WhatsApp not configured at all),
  the summary reads "0 sent, N failed" — no special-cased first-failure short-circuit,
  since the cause is visible either way and short-circuiting would hide partial
  successes if the failure were contact-specific instead.
- If the picker is closed without selecting a template, nothing is sent (existing
  `TemplatePicker` cancel behavior, unchanged).

## Testing

- Unit-level: none of the changed code is pure logic worth isolating — it's UI
  wiring over an already-tested API route (`route.test.ts` for
  `/api/whatsapp/send` already covers the `contact_id` path). No new test file
  planned; the plan should call out that this is a UI-only addition to a manually
  verified page (consistent with how `page.tsx` is currently untested).
- Manual verification (dev server): add/import a couple of contacts, send via the
  new row action to one, then multi-select several and send via bulk quick-send;
  confirm toasts, progress text, and that messages land in the Inbox thread for
  each contact.

## Out of scope

- Personalized bulk sends (use Broadcast wizard).
- Scheduling bulk sends (use Broadcast wizard).
- Any change to the Broadcast wizard, `resolve-conversation.ts`, or
  `/api/whatsapp/send` itself.
- A dedicated "recently added" filter/tag — the user selects contacts manually via
  the existing checkboxes, same as bulk delete.
