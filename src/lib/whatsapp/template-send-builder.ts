/**
 * Render a local `message_templates` row into a plain send-ready
 * message for Evolution API — no Meta "components"/approval concept.
 * Body/header {{N}} placeholders are substituted positionally; a
 * missing value leaves the placeholder text untouched rather than
 * throwing, so an under-filled template still sends something
 * legible instead of failing the whole broadcast/automation run.
 */

import type { MessageTemplate } from '@/types';
import { extractVariableIndices } from './template-validators';

export interface SendTimeParams {
  /** Values for body {{1}}, {{2}}, … indexed by variable position. */
  body?: string[];
  /** Value for a TEXT header's {{1}}, when the header has a variable. */
  headerText?: string;
}

export type RenderedTemplateMessage =
  | { kind: 'text'; text: string }
  | { kind: 'image' | 'video' | 'document'; mediaUrl: string; caption: string };

function substitute(text: string, values: string[] | undefined): string {
  if (!values || values.length === 0) return text;
  return text.replace(/\{\{(\d+)\}\}/g, (match, indexStr) => {
    const index = Number(indexStr) - 1;
    return values[index] !== undefined ? values[index] : match;
  });
}

export function renderTemplateMessage(
  template: MessageTemplate,
  params: SendTimeParams = {},
): RenderedTemplateMessage {
  const body = substitute(template.body_text, params.body);

  if (template.header_type === 'image' || template.header_type === 'video' || template.header_type === 'document') {
    if (!template.header_media_url) {
      throw new Error(
        `${template.header_type} header requires header_media_url to be set on the template.`,
      );
    }
    return { kind: template.header_type, mediaUrl: template.header_media_url, caption: body };
  }

  const parts: string[] = [];
  if (template.header_type === 'text' && template.header_content) {
    const headerVarCount = extractVariableIndices(template.header_content).length;
    parts.push(
      headerVarCount > 0 ? substitute(template.header_content, [params.headerText ?? '']) : template.header_content,
    );
  }
  parts.push(body);
  if (template.footer_text) parts.push(template.footer_text);

  return { kind: 'text', text: parts.join('\n\n') };
}
