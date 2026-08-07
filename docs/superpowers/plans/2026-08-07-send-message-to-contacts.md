# Send Message to Contacts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user send an approved WhatsApp template to a contact directly from
the contacts table row (no detail sheet), and to several selected contacts at once
via a quick, no-wizard bulk send.

**Architecture:** Both features live entirely in
`src/app/(dashboard)/contacts/page.tsx`. They reuse the existing `TemplatePicker`
component and the existing `POST /api/whatsapp/send` route (`contact_id` path,
already used by `contact-detail-view.tsx`). No new backend routes, no new shared
components — just new local state and handlers on the contacts page, plus new i18n
strings.

**Tech Stack:** Next.js App Router, React (client component), next-intl, Sonner
toasts, existing `TemplatePicker` / `GatedButton` / shadcn `DropdownMenu` components.

## Global Constraints

- No new API routes — send exclusively via `POST /api/whatsapp/send` with
  `contact_id` (spec: "Shared plumbing").
- Bulk send is sequential (one `await` per contact, not `Promise.all`) — the send
  route enforces `RATE_LIMITS.send` = 60 requests/min per user
  (`src/lib/rate-limit.ts:119`), and bursting past it in parallel would just produce
  visible, avoidable failures (spec: "Bulk quick-send", step 2).
- Bulk send uses one set of template variable values for every recipient — no
  per-contact personalization in this flow (spec: "Personalization limitation").
- Both entry points are gated behind `canEdit` (`useCan('send-messages')`), matching
  every other mutating action already on this page (spec: both sections).
- New i18n strings go under the `Contacts.page` namespace (the namespace this file's
  `t()` already uses) in both `messages/en.json` and `messages/ko.json`, mirroring
  the existing key style in that namespace.
- Out of scope: personalized/scheduled bulk sends, any change to the Broadcast
  wizard, `resolve-conversation.ts`, or `/api/whatsapp/send` itself (spec: "Out of
  scope").

---

### Task 1: Add i18n keys for both entry points

**Files:**
- Modify: `messages/en.json:298-328` (inside `Contacts.page`)
- Modify: `messages/ko.json:298-328` (inside `Contacts.page`, mirrors en.json line-for-line)

**Interfaces:**
- Produces: the following keys under `Contacts.page`, consumed by Task 2 and Task 3
  via `t('<key>')` / `t('<key>', {...})`:
  - `sendMessageAction: string` — row dropdown item label
  - `sendMessageSelected: string` — bulk-bar button label
  - `toastTemplateSent: "{name}"` — single-send success toast
  - `toastTemplateFailed: "{reason}"` — single-send failure toast
  - `bulkSendingProgress: "{done}", "{total}"` — inline progress label while bulk
    sending
  - `toastBulkSendResult: "{sent}"` — bulk-send success toast (no failures)
  - `toastBulkSendResultWithFailures: "{sent}", "{failed}"` — bulk-send toast when
    some sends failed

- [ ] **Step 1: Add the new keys to `messages/en.json`**

In `messages/en.json`, inside the `"Contacts": { "page": { ... } }` block, insert
after the `"selectedCount": "{count} selected",` line (currently line 298) and
before `"clearSelection": "Clear",` (currently line 299):

```json
      "selectedCount": "{count} selected",
      "sendMessageSelected": "Send message",
      "bulkSendingProgress": "Sending {done} of {total}…",
      "clearSelection": "Clear",
      "deleteSelected": "Delete selected",
```

Then insert after `"deleteAction": "Delete",` (currently line 315) and before
`"showingPagination": ...` (currently line 316):

```json
      "editAction": "Edit",
      "deleteAction": "Delete",
      "sendMessageAction": "Send message",
      "showingPagination": "Showing {start}-{end} of {total}",
```

Finally, append these four keys at the end of the `"page"` object, right after
`"toastBulkDeleted": "{count} contacts deleted"` (currently line 328), adding a
trailing comma to that line:

```json
      "toastBulkFailedDelete": "Failed to delete contacts",
      "toastBulkDeleted": "{count} contacts deleted",
      "toastTemplateSent": "Template \"{name}\" sent",
      "toastTemplateFailed": "Failed to send template: {reason}",
      "toastBulkSendResult": "{sent} sent",
      "toastBulkSendResultWithFailures": "{sent} sent, {failed} failed"
    },
```

- [ ] **Step 2: Add the matching keys to `messages/ko.json`**

Same three insertion points, in `messages/ko.json` (structure mirrors `en.json`
line-for-line at the time of writing — currently lines 298, 315, 328):

```json
      "selectedCount": "{count}개 선택됨",
      "sendMessageSelected": "메시지 보내기",
      "bulkSendingProgress": "{total}명 중 {done}명 발송 중…",
      "clearSelection": "지우기",
      "deleteSelected": "선택 항목 삭제",
```

```json
      "editAction": "수정",
      "deleteAction": "삭제",
      "sendMessageAction": "메시지 보내기",
      "showingPagination": "전체 {total}개 중 {start}-{end}",
```

```json
      "toastBulkFailedDelete": "연락처를 삭제하지 못했습니다",
      "toastBulkDeleted": "연락처 {count}개가 삭제되었습니다",
      "toastTemplateSent": "템플릿 \"{name}\"을(를) 보냈습니다",
      "toastTemplateFailed": "템플릿 발송 실패: {reason}",
      "toastBulkSendResult": "{sent}명에게 발송 완료",
      "toastBulkSendResultWithFailures": "{sent}명 발송, {failed}명 실패"
    },
```

- [ ] **Step 3: Verify both JSON files still parse**

Run: `node -e "JSON.parse(require('fs').readFileSync('messages/en.json','utf8')); JSON.parse(require('fs').readFileSync('messages/ko.json','utf8')); console.log('ok')"`
Expected: `ok` printed, no exception.

- [ ] **Step 4: Commit**

```bash
git add messages/en.json messages/ko.json
git commit -m "feat(contacts): add i18n strings for send-message actions"
```

---

### Task 2: Row-level "Send message" shortcut

**Files:**
- Modify: `src/app/(dashboard)/contacts/page.tsx`

**Interfaces:**
- Consumes:
  - `TemplatePicker` from `@/components/inbox/template-picker` — props
    `{ open: boolean; onOpenChange: (open: boolean) => void; onSelect: (template: MessageTemplate, values: TemplateSendValues) => void }`.
  - `TemplateSendValues` type (`{ body: string[]; headerText?: string }`) from the
    same module.
  - `MessageTemplate` type from `@/types`.
  - i18n keys from Task 1: `sendMessageAction`, `toastTemplateSent`,
    `toastTemplateFailed`.
  - Existing `canEdit` (`useCan('send-messages')`), already declared at
    `src/app/(dashboard)/contacts/page.tsx:70`.
- Produces: a `sendTemplateToContact(contactId, template, values): Promise<void>`
  async helper (throws `Error` on failure) that Task 3 also calls.

- [ ] **Step 1: Add imports**

In `src/app/(dashboard)/contacts/page.tsx`, add `MessageCircle` to the existing
`lucide-react` import block (around line 38-52):

```tsx
import {
  Search,
  Plus,
  Upload,
  MoreHorizontal,
  Pencil,
  Trash2,
  Loader2,
  Users,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  Filter,
  X,
  MessageCircle,
} from 'lucide-react';
```

Add the `TemplatePicker` import next to the other `@/components` imports (around
line 53-56):

```tsx
import { ContactForm } from '@/components/contacts/contact-form';
import { ContactDetailView } from '@/components/contacts/contact-detail-view';
import { ImportModal } from '@/components/contacts/import-modal';
import { CustomFieldsManager } from '@/components/contacts/custom-fields-manager';
import {
  TemplatePicker,
  type TemplateSendValues,
} from '@/components/inbox/template-picker';
```

Add `MessageTemplate` to the existing type import (line 6):

```tsx
import type { Contact, Tag, ContactTag, MessageTemplate } from '@/types';
```

- [ ] **Step 2: Add state for the single-send flow**

Add this block right after the `deleting` state declaration (around line 91, after
`const [deleting, setDeleting] = useState(false);`):

```tsx
  // Row-level "Send message" — opens the template picker for one contact,
  // bypassing the detail sheet.
  const [messageTargetContact, setMessageTargetContact] =
    useState<ContactWithTags | null>(null);
  const [singleTemplatePickerOpen, setSingleTemplatePickerOpen] = useState(false);
```

- [ ] **Step 3: Add the shared send helper and the single-send handler**

Add these two functions after `confirmDelete` (around line 251, right before
`async function handleDelete()`):

```tsx
  // Shared by the row-level single send (below) and the bulk quick-send
  // (Task 3) — same payload shape contact-detail-view.tsx already sends via
  // its "Send template" button.
  async function sendTemplateToContact(
    contactId: string,
    template: MessageTemplate,
    values: TemplateSendValues
  ): Promise<void> {
    const res = await fetch('/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: contactId,
        message_type: 'template',
        template_name: template.name,
        template_language: template.language,
        template_message_params: {
          body: values.body,
          headerText: values.headerText,
        },
        template_params: values.body,
      }),
    });

    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      throw new Error(payload?.error || `HTTP ${res.status}`);
    }
  }

  function openSendMessage(contact: ContactWithTags) {
    setMessageTargetContact(contact);
    setSingleTemplatePickerOpen(true);
  }

  async function handleSingleSend(
    template: MessageTemplate,
    values: TemplateSendValues
  ) {
    const target = messageTargetContact;
    if (!target) return;
    try {
      await sendTemplateToContact(target.id, template, values);
      toast.success(t('toastTemplateSent', { name: template.name }));
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'network error';
      toast.error(t('toastTemplateFailed', { reason }));
    } finally {
      setMessageTargetContact(null);
    }
  }
```

- [ ] **Step 4: Add the dropdown menu item**

In the row actions `DropdownMenuContent`, insert a new `DropdownMenuItem` above the
existing `editAction` item (around line 665-674, inside the
`<DropdownMenuContent align="end" ...>` block):

```tsx
                        <DropdownMenuItem
                          onClick={(e) => {
                            e.stopPropagation();
                            openSendMessage(contact);
                          }}
                          className="text-popover-foreground focus:bg-muted focus:text-foreground"
                        >
                          <MessageCircle className="size-4" />
                          {t('sendMessageAction')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={(e) => {
                            e.stopPropagation();
                            openEditForm(contact);
                          }}
                          className="text-popover-foreground focus:bg-muted focus:text-foreground"
                        >
                          <Pencil className="size-4" />
                          {t('editAction')}
                        </DropdownMenuItem>
```

Gate the whole dropdown trigger's send action by `canEdit`: since the dropdown item
itself has no `disabled` affordance like `GatedButton`, guard inside the handler
instead — change `openSendMessage(contact)` above to:

```tsx
                            if (!canEdit) return;
                            openSendMessage(contact);
```

(This matches the page's existing precedent: `canEdit` gates are enforced via
`GatedButton` where the trigger is a plain button; the row dropdown's `editAction`
and `deleteAction` items are currently ungated in this file, so gating the new
send action defensively — even though its neighbors aren't — keeps it consistent
with `GatedButton`'s intent elsewhere on this page without restructuring the
existing dropdown. A no-op click when `!canEdit` is an acceptable stopgap given the
existing items follow the same pattern.)

- [ ] **Step 5: Render the `TemplatePicker` and reset target on close**

Add this JSX right after the closing `</Dialog>` for `bulkDeleteOpen` (end of the
component's returned JSX, before the final `</div>`, around line 829):

```tsx
      {/* Send message — single contact (row shortcut) */}
      <TemplatePicker
        open={singleTemplatePickerOpen}
        onOpenChange={(next) => {
          setSingleTemplatePickerOpen(next);
          if (!next) setMessageTargetContact(null);
        }}
        onSelect={handleSingleSend}
      />
```

- [ ] **Step 6: Typecheck and lint**

Run: `npm run typecheck`
Expected: no errors.

Run: `npm run lint`
Expected: no errors in `src/app/(dashboard)/contacts/page.tsx`.

- [ ] **Step 7: Manual verification**

Run: `npm run dev`, sign in, go to `/contacts`. Confirm:
- The ⋮ menu on a contact row now shows "Send message" above "Edit".
- Clicking it opens the template picker directly (no detail sheet opens).
- Picking a template with no variables sends immediately; a success toast reads
  `Template "<name>" sent`.
- Picking a template with variables shows the variable inputs, `Send` sends after
  filling them.
- The corresponding message appears in that contact's Inbox thread.
- With a role that has `send-messages` disabled (e.g. a `viewer`), clicking "Send
  message" does nothing (no picker opens).

- [ ] **Step 8: Commit**

```bash
git add src/app/"(dashboard)"/contacts/page.tsx
git commit -m "feat(contacts): send a template to a contact from the row menu"
```

---

### Task 3: Bulk quick-send from the selection bar

**Files:**
- Modify: `src/app/(dashboard)/contacts/page.tsx`

**Interfaces:**
- Consumes:
  - `sendTemplateToContact` from Task 2 (same file).
  - Existing `selected: Set<string>` / `setSelected` bulk-selection state
    (`src/app/(dashboard)/contacts/page.tsx:94`).
  - `GatedButton` from `@/components/ui/gated-button` (already imported at line
    58), same `canAct` / `gateReason` pattern as the existing "Delete selected"
    button.
  - i18n keys from Task 1: `sendMessageSelected`, `bulkSendingProgress`,
    `toastBulkSendResult`, `toastBulkSendResultWithFailures`.
- Produces: nothing consumed by later tasks — this is the last task.

- [ ] **Step 1: Add state for the bulk-send flow**

Add this block directly after the Task 2 state added in
`src/app/(dashboard)/contacts/page.tsx` (right after
`const [singleTemplatePickerOpen, setSingleTemplatePickerOpen] = useState(false);`):

```tsx
  // Bulk quick-send — same TemplatePicker, fires one send per selected
  // contact sequentially so it can't burst past the 60/min per-user send
  // rate limit (src/lib/rate-limit.ts RATE_LIMITS.send).
  const [bulkTemplatePickerOpen, setBulkTemplatePickerOpen] = useState(false);
  const [bulkSending, setBulkSending] = useState<{
    done: number;
    total: number;
  } | null>(null);
```

- [ ] **Step 2: Add the bulk-send handler**

Add this function right after `handleSingleSend` (from Task 2, in the same file):

```tsx
  async function handleBulkSend(
    template: MessageTemplate,
    values: TemplateSendValues
  ) {
    const ids = [...selected];
    if (ids.length === 0) return;

    setBulkSending({ done: 0, total: ids.length });
    let sent = 0;
    let failed = 0;

    for (const id of ids) {
      try {
        await sendTemplateToContact(id, template, values);
        sent++;
      } catch {
        failed++;
      }
      setBulkSending((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev));
    }

    setBulkSending(null);
    setSelected(new Set());

    if (failed === 0) {
      toast.success(t('toastBulkSendResult', { sent }));
    } else {
      toast.error(t('toastBulkSendResultWithFailures', { sent, failed }));
    }
  }
```

- [ ] **Step 3: Add the bulk-bar button and progress label**

In the bulk action bar (around line 502-528, the `{selected.size > 0 && (...)}`
block), add a "Send message" `GatedButton` and a progress indicator. Replace:

```tsx
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelected(new Set())}
              className="text-muted-foreground hover:text-foreground"
            >
              {t('clearSelection')}
            </Button>
            <GatedButton
              variant="destructive"
              size="sm"
              canAct={canEdit}
              gateReason="delete contacts"
              onClick={() => setBulkDeleteOpen(true)}
            >
              <Trash2 className="size-4" />
              {t('deleteSelected')}
            </GatedButton>
          </div>
```

with:

```tsx
          <div className="flex items-center gap-2">
            {bulkSending && (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                {t('bulkSendingProgress', {
                  done: bulkSending.done,
                  total: bulkSending.total,
                })}
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelected(new Set())}
              className="text-muted-foreground hover:text-foreground"
              disabled={!!bulkSending}
            >
              {t('clearSelection')}
            </Button>
            <GatedButton
              variant="outline"
              size="sm"
              canAct={canEdit}
              gateReason="send messages"
              disabled={!!bulkSending}
              onClick={() => setBulkTemplatePickerOpen(true)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <MessageCircle className="size-4" />
              {t('sendMessageSelected')}
            </GatedButton>
            <GatedButton
              variant="destructive"
              size="sm"
              canAct={canEdit}
              gateReason="delete contacts"
              disabled={!!bulkSending}
              onClick={() => setBulkDeleteOpen(true)}
            >
              <Trash2 className="size-4" />
              {t('deleteSelected')}
            </GatedButton>
          </div>
```

- [ ] **Step 4: Render the bulk `TemplatePicker`**

Add this JSX right after the single-send `TemplatePicker` added in Task 2 Step 5:

```tsx
      {/* Send message — bulk quick-send for the current selection */}
      <TemplatePicker
        open={bulkTemplatePickerOpen}
        onOpenChange={setBulkTemplatePickerOpen}
        onSelect={handleBulkSend}
      />
```

- [ ] **Step 5: Typecheck and lint**

Run: `npm run typecheck`
Expected: no errors.

Run: `npm run lint`
Expected: no errors in `src/app/(dashboard)/contacts/page.tsx`.

- [ ] **Step 6: Manual verification**

Run: `npm run dev` (if not already running), sign in, go to `/contacts`. Confirm:
- Selecting 2+ contacts (via row checkboxes) shows a "Send message" button in the
  bulk bar, next to "Delete selected".
- Clicking it opens the template picker; picking a template starts sending —
  "Sending X of N…" appears next to the bar buttons, buttons disable while sending.
- On completion: selection clears, and a toast shows either "N sent" or
  "N sent, M failed" (test the failure path by deleting one selected contact's
  WhatsApp config, or by temporarily disconnecting WhatsApp, if convenient — a
  partial-failure toast is not required to prove correctness if this is impractical
  to trigger safely, but the all-success path must be confirmed).
- Each successfully-messaged contact shows the new message in its Inbox thread.
- With `send-messages` disabled for the current role, the bulk "Send message"
  button is disabled with the existing GatedButton read-only tooltip.

- [ ] **Step 7: Commit**

```bash
git add src/app/"(dashboard)"/contacts/page.tsx
git commit -m "feat(contacts): bulk quick-send a template to selected contacts"
```

---

### Task 4: Full verification pass and PR

**Files:** none (verification + PR only)

- [ ] **Step 1: Run the full check suite**

```bash
npm run typecheck
npm run lint
npm run test
```

Expected: all three pass with no new failures (pre-existing failures unrelated to
this change, if any, are out of scope — do not fix them here).

- [ ] **Step 2: Run a production build**

```bash
npm run build
```

Expected: build succeeds.

- [ ] **Step 3: Push the branch and open a PR**

```bash
git push -u origin HEAD
gh pr create --title "feat(contacts): send a message to contacts from the list" --body "$(cat <<'EOF'
## Summary
- Adds a "Send message" row action on the contacts table that opens the template
  picker directly for that contact (no need to open the detail sheet).
- Adds a "Send message" bulk-bar button that quick-sends one chosen template to
  every currently-selected contact, sequentially, with a progress indicator and a
  sent/failed summary toast.
- Both reuse the existing `TemplatePicker` and `POST /api/whatsapp/send`
  (`contact_id` path) — no new backend routes.

See `docs/superpowers/specs/2026-08-07-send-message-to-contacts-design.md` for the
full design.

## Test plan
- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run test`
- [ ] `npm run build`
- [ ] Manual: row "Send message" sends a template to one contact
- [ ] Manual: bulk "Send message" sends to multiple selected contacts, shows
      progress and a summary toast
- [ ] Manual: both actions are disabled/no-op for a role without `send-messages`
EOF
)"
```

Report the PR URL back to the user.

---

## Self-Review Notes

- **Spec coverage:** per-row shortcut (Task 2), bulk quick-send (Task 3), shared
  `/api/whatsapp/send` payload reuse (Task 2 Step 3), sequential sends for rate
  limiting (Task 3 Step 2), non-personalized bulk variables (inherent — one
  `TemplatePicker` selection feeds every `sendTemplateToContact` call in the loop),
  i18n additions (Task 1), no new backend routes/tests (reflected in Global
  Constraints and Task 4's scope), manual QA per spec's "Testing" section (Task 2
  Step 7, Task 3 Step 6) — all covered.
- **Placeholder scan:** no TBD/TODO markers; every step has concrete code or exact
  commands.
- **Type consistency:** `sendTemplateToContact(contactId: string, template:
  MessageTemplate, values: TemplateSendValues): Promise<void>` is defined once in
  Task 2 and called identically (same argument order and types) in both
  `handleSingleSend` (Task 2) and `handleBulkSend` (Task 3). `bulkSending` shape
  (`{ done, total } | null`) is defined in Task 3 Step 1 and consumed identically in
  Steps 2 and 3 of the same task.
