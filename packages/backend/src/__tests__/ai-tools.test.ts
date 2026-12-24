/** Laço de ferramentas da IA: executa, devolve o resultado e sempre termina. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { openaiCreate, anthropicCreate, agent } = vi.hoisted(() => ({ openaiCreate: vi.fn(), anthropicCreate: vi.fn(), agent: { model: 'gpt-4o-mini' } }));
vi.mock('openai', () => ({ default: vi.fn(() => ({ chat: { completions: { create: openaiCreate } } })) }));
vi.mock('@anthropic-ai/sdk', () => ({ default: vi.fn(() => ({ messages: { create: anthropicCreate } })) }));
vi.mock('../lib/prisma.js', () => ({
  default: {
    agent: { findFirst: vi.fn(async () => ({ id: 'a', isActive: true, temperature: 0.5, systemPrompt: 'Oi', toneOfVoice: 'x', language: 'pt', customPrompt: null, ...agent })) },
    aiUsageMonthly: { upsert: vi.fn() },
  },
}));
vi.mock('../services/knowledge.service.js', () => ({ getAgentContext: vi.fn(async () => '') }));
vi.mock('../services/api-keys.service.js', () => ({ getDecryptedKey: vi.fn(async () => 'k') }));
import { generateResponse } from '../services/ai.service.js';

const execute = vi.fn(async () => 'livre');
const toolkit = { instructions: 'REGRAS', tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }], execute };
const ask = (o = {}) => generateResponse('a', 't', [{ role: 'user', content: 'oi' }], o);
beforeEach(() => { vi.clearAllMocks(); });

describe('OpenAI', () => {
  const call = { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{"x":1}' } }] } }] };
  beforeEach(() => { agent.model = 'gpt-4o-mini'; });
  it('sem ferramentas, pedido igual ao de antes', async () => {
    openaiCreate.mockResolvedValue({ choices: [{ message: { content: 'olá' } }] });
    expect(await ask()).toBe('olá');
    expect(openaiCreate.mock.calls[0][0]).not.toHaveProperty('tools');
  });
  it('executa e responde', async () => {
    openaiCreate.mockResolvedValueOnce(call).mockResolvedValueOnce({ choices: [{ message: { content: 'tem vaga' } }] });
    expect(await ask({ toolkit })).toBe('tem vaga');
    expect(execute).toHaveBeenCalledWith('t', { x: 1 });
    expect(openaiCreate.mock.calls[0][0].messages[0].content).toContain('REGRAS');
  });
  it('IA insistindo em ferramentas não gira para sempre', async () => {
    openaiCreate.mockResolvedValue(call);
    await ask({ toolkit });
    expect(openaiCreate).toHaveBeenCalledTimes(6);
    expect(openaiCreate.mock.calls[5][0].tool_choice).toBe('none');
  });
});

describe('Anthropic', () => {
  const call = { content: [{ type: 'tool_use', id: 'c1', name: 't', input: { x: 1 } }] };
  beforeEach(() => { agent.model = 'claude-3-haiku'; });
  it('executa e responde', async () => {
    anthropicCreate.mockResolvedValueOnce(call).mockResolvedValueOnce({ content: [{ type: 'text', text: 'tem vaga' }] });
    expect(await ask({ toolkit })).toBe('tem vaga');
    expect(execute).toHaveBeenCalledWith('t', { x: 1 });
  });
  it('sempre termina', async () => {
    anthropicCreate.mockResolvedValue(call);
    await ask({ toolkit });
    expect(anthropicCreate).toHaveBeenCalledTimes(6);
  });
});
