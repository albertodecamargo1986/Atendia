/** Google Gemini: chave, respostas, ferramentas, comprovantes e áudio (ouvir e falar). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const { h } = vi.hoisted(() => {
  process.env.SESSION_ENCRYPTION_KEY = 'a'.repeat(64);
  for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY']) delete process.env[k];
  return { h: { keys: {} as Record<string, string>, create: vi.fn(), whisper: vi.fn(), speech: vi.fn(), clients: [] as any[], model: 'gemini-3.5-flash-lite' } };
});
vi.mock('openai', () => ({ default: vi.fn((o: any) => { h.clients.push(o); return { chat: { completions: { create: h.create } }, audio: { transcriptions: { create: async (a: any) => { for await (const _ of a.file); return h.whisper(a); } }, speech: { create: h.speech } } }; }) }));
vi.mock('../lib/uploads.js', async (orig) => ({ ...(await orig<object>()), tenantUploadDir: () => os.tmpdir() }));
vi.mock('../services/knowledge.service.js', () => ({ getAgentContext: vi.fn(async () => '') }));
vi.mock('../lib/prisma.js', () => ({
  default: {
    agent: { findFirst: vi.fn(async () => ({ id: 'a', isActive: true, model: h.model, temperature: 0.7, systemPrompt: 'Oi', toneOfVoice: '', language: 'pt-BR', customPrompt: null })) },
    aiUsageMonthly: { upsert: vi.fn() },
    tenantApiKey: { findUnique: vi.fn(async ({ where }: any) => { const k = h.keys[where.tenantId_provider.provider]; return k ? { keyEnc: encryptSecret(k) } : null; }) },
  },
}));
import { encryptSecret } from '../lib/secret-box.js';
import { generateResponse, readJsonFromMedia, testAgent } from '../services/ai.service.js';
import { testApiKey } from '../services/api-keys.service.js';
import { convertWav, generateAudioResponse, transcribeAudio } from '../services/voice.service.js';

const wav = () => {
  const pcm = Buffer.alloc(24000);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(24000, 24); head.writeUInt32LE(48000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
};
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const audioFile = path.join(os.tmpdir(), `gemini-teste-${process.pid}.ogg`);
let fetchMock: any;
const noCredit = Object.assign(new Error('429 You have no credits remaining.'), { status: 429, code: 'credit_balance_exhausted' });

beforeEach(() => {
  vi.clearAllMocks();
  h.keys = { GEMINI: 'g-chave' }; h.clients = []; h.model = 'gemini-3.5-flash-lite';
  h.create.mockReset(); h.whisper.mockReset(); h.speech.mockReset();
  fs.writeFileSync(audioFile, 'OggS-teste');
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'pensando', thought: true }, { text: ' Quero um quarto ' }] } }] })));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); fs.rmSync(audioFile, { force: true }); });

describe('respostas', () => {
  it('usa o endereço do Google e deixa folga para o raciocínio', async () => {
    h.create.mockResolvedValue({ choices: [{ message: { content: 'Olá!' } }] });
    expect(await generateResponse('a', 't', [{ role: 'user', content: 'oi' }])).toBe('Olá!');
    expect(h.clients[0]).toMatchObject({ apiKey: 'g-chave', baseURL: expect.stringContaining('generativelanguage.googleapis.com') });
    const body = h.create.mock.calls[0][0];
    expect(body).toMatchObject({ model: 'gemini-3.5-flash-lite', reasoning_effort: 'low' });
    expect(body.max_tokens).toBeGreaterThan(4000);
    expect(body).not.toHaveProperty('temperature');
  });
  it('devolve a assinatura do Gemini na rodada seguinte das ferramentas', async () => {
    const call = { id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' }, extra_content: { google: { thought_signature: 'abc' } } };
    h.create.mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [call] } }] }).mockResolvedValueOnce({ choices: [{ message: { content: 'feito' } }] });
    const toolkit = { instructions: '', tools: [{ name: 'x', description: '', parameters: {} }], execute: async () => 'ok' };
    expect(await generateResponse('a', 't', [{ role: 'user', content: 'oi' }], { toolkit })).toBe('feito');
    expect(JSON.stringify(h.create.mock.calls[1][0].messages)).toContain('thought_signature');
  });
  it('lê o comprovante com a chave do Gemini', async () => {
    h.create.mockResolvedValue({ choices: [{ message: { content: '{"amount":10}' } }] });
    expect(await readJsonFromMedia('t', 'gemini-helium', 'leia', { imageBase64: 'x', mimetype: 'image/jpeg' })).toEqual({ amount: 10 });
    expect(h.clients[0].apiKey).toBe('g-chave');
  });
});

describe('avisos claros', () => {
  it('sem crédito na OpenAI: o teste do agente diz isso', async () => {
    h.keys = { OPENAI: 'k' }; h.model = 'gpt-4o-mini';
    h.create.mockRejectedValue(noCredit);
    await expect(testAgent('a', 't', 'oi')).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining('sem crédito') });
    expect(await testApiKey('OPENAI', 'k')).toMatchObject({ valid: false, error: expect.stringContaining('sem crédito') });
  });
  it('chave do Gemini recusada, sem expor a chave no endereço', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 400 }));
    expect((await testApiKey('GEMINI', 'segredo')).valid).toBe(false);
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('segredo');
  });
});

describe('IAs grátis', () => {
  it.each([
    ['GROQ', 'groq:qwen/qwen3.8-27b', 'qwen/qwen3.8-27b', 'api.groq.com', { reasoning_effort: 'none' }],
    ['OPENROUTER', 'openrouter:openrouter/free', 'openrouter/free', 'openrouter.ai', {}],
    ['NVIDIA', 'nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'integrate.api.nvidia.com', { chat_template_kwargs: { enable_thinking: false } }],
  ])('%s: endereço, chave e modelo certos, sem mostrar o raciocínio', async (provider, model, sent, host, extra) => {
    h.keys = { [provider]: 'k-' + provider, OPENAI: 'errada' }; h.model = model;
    h.create.mockResolvedValue({ choices: [{ message: { content: '<think>segredo</think> Olá!' } }] });
    expect(await generateResponse('a', 't', [{ role: 'user', content: 'oi' }])).toBe('Olá!');
    expect(h.clients[0]).toMatchObject({ apiKey: 'k-' + provider, baseURL: expect.stringContaining(host) });
    expect(h.create.mock.calls[0][0]).toMatchObject({ model: sent, ...extra });
  });
  it('sem a chave: diz qual falta', async () => {
    h.keys = {}; h.model = 'groq:qwen/qwen3.8-27b';
    await expect(testAgent('a', 't', 'oi')).rejects.toThrow(/chave Groq/);
  });
  it('Groq ouve áudio quando a OpenAI está sem crédito', async () => {
    h.keys = { OPENAI: 'k', GROQ: 'g' };
    h.whisper.mockRejectedValueOnce(noCredit).mockResolvedValueOnce({ text: 'tem vaga?' });
    expect(await transcribeAudio(audioFile, 't')).toBe('tem vaga?');
    expect(h.whisper.mock.calls[1][0].model).toBe('whisper-large-v3-turbo');
  });
});

describe('ouvir áudio', () => {
  it('só com Gemini: transcreve por ele', async () => {
    expect(await transcribeAudio(audioFile, 't')).toBe('Quero um quarto');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).contents[0].parts[0].inlineData.mimeType).toBe('audio/ogg');
  });
  it('OpenAI sem crédito: passa para o Gemini', async () => {
    h.keys.OPENAI = 'k'; h.whisper.mockRejectedValue(noCredit);
    expect(await transcribeAudio(audioFile, 't')).toBe('Quero um quarto');
  });
  it('OpenAI funcionando: continua nela', async () => {
    h.keys.OPENAI = 'k'; h.whisper.mockResolvedValue({ text: 'oi' });
    expect(await transcribeAudio(audioFile, 't')).toBe('oi');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe.skipIf(!hasFfmpeg)('falar', () => {
  it('OpenAI sem crédito: voz do Gemini vira OGG/Opus', async () => {
    h.keys.OPENAI = 'k'; h.speech.mockRejectedValue(noCredit);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'audio', data: wav().toString('base64') }] }] })));
    const file = await generateAudioResponse('Olá *Ana* <risos>', 'nova', 't', 'openai', 'opus');
    const out = fs.readFileSync(file); fs.rmSync(file);
    expect(file.endsWith('.ogg')).toBe(true);
    expect(out.subarray(0, 4).toString()).toBe('OggS');
    expect(out.includes('OpusHead')).toBe(true);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.store).toBe(false);
    expect(body.input[0].content[0].text).toBe('Olá Ana risos');
  });
  it('áudio estragado dá erro, não trava', async () => {
    await expect(convertWav(Buffer.from('lixo'), 'opus')).rejects.toThrow();
  });
});
