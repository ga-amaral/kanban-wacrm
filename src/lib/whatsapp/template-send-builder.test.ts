import { describe, expect, it } from 'vitest';
import { renderTemplateMessage } from './template-send-builder';
import type { MessageTemplate } from '@/types';

function baseTemplate(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 't1',
    user_id: 'u1',
    account_id: 'a1',
    name: 'welcome',
    category: 'Utility',
    language: 'en_US',
    body_text: 'Hello {{1}}, your order {{2}} shipped.',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('renderTemplateMessage', () => {
  it('substitutes body variables in order', () => {
    const result = renderTemplateMessage(baseTemplate(), { body: ['Ana', '#42'] });
    expect(result).toEqual({ kind: 'text', text: 'Hello Ana, your order #42 shipped.' });
  });

  it('prepends a text header and appends the footer', () => {
    const template = baseTemplate({
      header_type: 'text',
      header_content: 'Order update',
      footer_text: 'Thanks for shopping with us',
    });
    const result = renderTemplateMessage(template, { body: ['Ana', '#42'] });
    expect(result).toEqual({
      kind: 'text',
      text: 'Order update\n\nHello Ana, your order #42 shipped.\n\nThanks for shopping with us',
    });
  });

  it('substitutes a {{1}} text header from headerText', () => {
    const template = baseTemplate({ header_type: 'text', header_content: 'Hi {{1}}!' });
    const result = renderTemplateMessage(template, { body: ['Ana', '#42'], headerText: 'Ana' });
    expect(result.kind).toBe('text');
    expect((result as { text: string }).text.startsWith('Hi Ana!\n\n')).toBe(true);
  });

  it('returns a media render when header_type is image/video/document', () => {
    const template = baseTemplate({
      header_type: 'image',
      header_media_url: 'https://files.example.com/promo.jpg',
      body_text: 'Check this out',
    });
    const result = renderTemplateMessage(template, {});
    expect(result).toEqual({
      kind: 'image',
      mediaUrl: 'https://files.example.com/promo.jpg',
      caption: 'Check this out',
    });
  });

  it('throws when a media header has no header_media_url', () => {
    const template = baseTemplate({ header_type: 'video' });
    expect(() => renderTemplateMessage(template, {})).toThrow(/media/i);
  });

  it('leaves unmatched {{N}} placeholders as-is when no value is supplied', () => {
    const result = renderTemplateMessage(baseTemplate(), {});
    expect(result).toEqual({ kind: 'text', text: 'Hello {{1}}, your order {{2}} shipped.' });
  });
});
