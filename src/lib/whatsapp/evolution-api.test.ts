import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sendTextMessage,
  sendMediaMessage,
  sendReactionMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  markAsRead,
  getConnectionState,
} from './evolution-api';

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
function errorResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const base = { baseUrl: 'https://evo.example.com', instanceName: 'main', apiKey: 'key123' };

describe('sendTextMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG1' } }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs to /message/sendText/{instance} with apikey header', async () => {
    const result = await sendTextMessage({ ...base, to: '5511999999999', text: 'hi' });
    expect(result).toEqual({ messageId: 'MSG1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendText/main');
    expect(init.headers.apikey).toBe('key123');
    const body = JSON.parse(init.body);
    expect(body.number).toBe('5511999999999');
    expect(body.text).toBe('hi');
  });

  it('throws with the Evolution error message on non-2xx', async () => {
    fetchMock.mockResolvedValue(errorResponse(400, { message: 'invalid number' }));
    await expect(
      sendTextMessage({ ...base, to: 'bad', text: 'hi' }),
    ).rejects.toThrow('invalid number');
  });
});

describe('sendMediaMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG2' } }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs to /message/sendMedia/{instance} with mediatype + media link', async () => {
    const result = await sendMediaMessage({
      ...base,
      to: '5511999999999',
      kind: 'image',
      link: 'https://files.example.com/a.jpg',
      caption: 'look',
    });
    expect(result).toEqual({ messageId: 'MSG2' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendMedia/main');
    const body = JSON.parse(init.body);
    expect(body.mediatype).toBe('image');
    expect(body.media).toBe('https://files.example.com/a.jpg');
    expect(body.caption).toBe('look');
  });
});

describe('sendReactionMessage', () => {
  it('POSTs to /message/sendReaction/{instance}', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG3' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendReactionMessage({
      ...base,
      to: '5511999999999',
      targetMessageId: 'MSG1',
      emoji: '👍',
    });
    expect(result).toEqual({ messageId: 'MSG3' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendReaction/main');
    vi.unstubAllGlobals();
  });
});

describe('sendInteractiveButtons', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends native buttons on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ key: { id: 'MSG4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendInteractiveButtons({
      ...base,
      to: '5511999999999',
      bodyText: 'Pick one',
      buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    });
    expect(result).toEqual({ messageId: 'MSG4' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/message/sendButtons/main');
  });

  it('falls back to numbered text when the native call fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(500, { message: 'buttons unsupported' }))
      .mockResolvedValueOnce(okResponse({ key: { id: 'MSG5' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendInteractiveButtons({
      ...base,
      to: '5511999999999',
      bodyText: 'Pick one',
      buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    });
    expect(result).toEqual({ messageId: 'MSG5' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[1];
    expect(fallbackUrl).toBe('https://evo.example.com/message/sendText/main');
    const body = JSON.parse(fallbackInit.body);
    expect(body.text).toContain('Pick one');
    expect(body.text).toContain('1. A');
    expect(body.text).toContain('2. B');
  });
});

describe('markAsRead', () => {
  it('POSTs to /chat/markMessageAsRead/{instance}', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({}));
    vi.stubGlobal('fetch', fetchMock);
    await markAsRead({ ...base, remoteJid: '5511999999999@s.whatsapp.net', messageId: 'MSG1' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/chat/markMessageAsRead/main');
    vi.unstubAllGlobals();
  });
});

describe('getConnectionState', () => {
  it('GETs /instance/connectionState/{instance}', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({ instance: { state: 'open' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await getConnectionState(base);
    expect(result).toEqual({ state: 'open' });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://evo.example.com/instance/connectionState/main');
    vi.unstubAllGlobals();
  });
});
