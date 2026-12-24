import { NotFoundError, ValidationError, ForbiddenError } from '../lib/errors.js';
import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import Anthropic from '@anthropic-ai/sdk';
import prisma from '../lib/prisma.js';
import { getAgentContext } from './knowledge.service.js';
import { getDecryptedKey } from './api-keys.service.js';
import { toFriendlyAiError } from '../lib/ai-errors.js';
import { COMPAT, compatProviderOf, type CompatProvider } from '../lib/ai-compat.js';

/** Ações que a IA pode executar durante a resposta (ex.: criar reserva). */
export interface AiToolkit {
  /** Texto acrescentado às instruções do agente */
  instructions: string;
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  /** Nunca lança: devolve texto (inclusive de erro) para a IA */
  execute: (name: string, args: Record<string, unknown>) => Promise<string>;
}

/** Rodadas de ferramentas por resposta: evita laço infinito e custo sem fim. */
const MAX_TOOL_ROUNDS = 5;
const NO_ANSWER = 'Desculpe, não consegui gerar uma resposta.';
const MAX_CONTEXT_MESSAGES = 20;
const AI_TIMEOUT_MS = 30000;

const MODEL_MAP: Record<string, string> = {
  'gpt-4o-mini': 'gpt-4o-mini',
  'gpt-4o': 'gpt-4o',
  'gpt-4.1-mini': 'gpt-4.1-mini',
  'gpt-4.1': 'gpt-4.1',
  'claude-3-haiku': 'claude-haiku-4-5-20251001',
  'claude-3-sonnet': 'claude-sonnet-4-20250514',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5-20251001',
  'claude-sonnet-4-20250514': 'claude-sonnet-4-20250514',
};

function buildMessages(systemPrompt: string, messages: { role: string; content: string }[]): ChatCompletionMessageParam[] {
  const context: ChatCompletionMessageParam[] = messages.slice(-MAX_CONTEXT_MESSAGES).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' as const : 'user' as const,
    content: m.content,
  }));

  return [{ role: 'system' as const, content: systemPrompt }, ...context];
}

async function getOpenAIClient(tenantId: string): Promise<OpenAI> {
  const tenantKey = await getDecryptedKey(tenantId, 'OPENAI');
  const apiKey = tenantKey || process.env.OPENAI_API_KEY;
  if (!apiKey) throw new ValidationError('Nenhuma API Key OpenAI configurada. Adicione em Configurações > Chave da IA.');
  return new OpenAI({ apiKey, timeout: AI_TIMEOUT_MS });
}

async function getAnthropicClient(tenantId: string): Promise<Anthropic> {
  const tenantKey = await getDecryptedKey(tenantId, 'ANTHROPIC');
  const apiKey = tenantKey || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new ValidationError('Nenhuma API Key Anthropic configurada. Adicione em Configurações > Chave da IA.');
  return new Anthropic({ apiKey, timeout: AI_TIMEOUT_MS });
}

function getChatClient(tenantId: string, model: string): Promise<OpenAI> {
  const provider = compatProviderOf(model);
  return provider ? getCompatClient(tenantId, provider) : getOpenAIClient(tenantId);
}

async function getCompatClient(tenantId: string, provider: CompatProvider): Promise<OpenAI> {
  const apiKey = (await getDecryptedKey(tenantId, provider)) || (provider === 'GEMINI' ? process.env.GEMINI_API_KEY : undefined);
  if (!apiKey) throw new ValidationError(`Nenhuma chave ${COMPAT[provider].name} configurada. Adicione em Configurações > Chave da IA.`);
  return new OpenAI({ apiKey, baseURL: COMPAT[provider].baseURL, timeout: AI_TIMEOUT_MS });
}

/** Nome do modelo no provedor e limites do pedido (o raciocínio também conta em max_tokens). */
function chatParams(model: string, maxTokens: number, temperature: number) {
  const provider = compatProviderOf(model);
  if (!provider) return { model: MODEL_MAP[model] || model, max_tokens: maxTokens, temperature };
  const c = COMPAT[provider];
  return {
    model: c.stripPrefix ? model.slice(c.prefix.length) : model,
    max_tokens: maxTokens + c.reasoningTokens,
    ...(c.temperature ? { temperature } : {}),
    ...c.extra,
  };
}

/** Alguns modelos abertos deixam o raciocínio dentro da resposta: o cliente nunca pode ver. */
const stripThinking = (text: string) => text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();

export async function generateResponse(
  agentId: string,
  tenantId: string,
  conversationMessages: { role: string; content: string }[],
  options: { allowInactive?: boolean; toolkit?: AiToolkit | null } = {}
): Promise<string> {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId },
  });

  if (!agent) throw new NotFoundError('Agente', agentId);
  if (!agent.isActive && !options.allowInactive) throw new ForbiddenError('Agente inativo');

  // Temperatura configurada no agente (0 a 2), com fallback seguro
  const temperature = Number.isFinite(agent.temperature) ? Math.min(Math.max(agent.temperature, 0), 2) : 0.7;

  let systemPrompt = buildFullPrompt(agent);

  const knowledgeContext = await getAgentContext(agentId, tenantId);
  if (knowledgeContext) {
    const maxKnowledgeChars = 6000;
    const truncated = knowledgeContext.length > maxKnowledgeChars
      ? knowledgeContext.substring(0, maxKnowledgeChars) + '\n[... conteúdo truncado ...]'
      : knowledgeContext;
    systemPrompt += `\n\n--- Base de Conhecimento ---\n${truncated}\n--- Fim da Base de Conhecimento ---\nUse estas informações para responder com precisão quando relevante.`;
  }

  const toolkit = options.toolkit ?? null;
  if (toolkit) systemPrompt += `\n\n${toolkit.instructions}`;

  let response: string;

  if (agent.model.startsWith('gpt') || compatProviderOf(agent.model)) {
    response = await callOpenAI(tenantId, agent.model, systemPrompt, conversationMessages, temperature, toolkit);
  } else if (agent.model.startsWith('claude')) {
    response = await callAnthropic(tenantId, agent.model, systemPrompt, conversationMessages, temperature, toolkit);
  } else {
    throw new ValidationError(`Modelo não suportado: ${agent.model}`);
  }

  await prisma.aiUsageMonthly.upsert({
    where: { tenantId_year_month: { tenantId, year: new Date().getFullYear(), month: new Date().getMonth() + 1 } },
    create: { tenantId, year: new Date().getFullYear(), month: new Date().getMonth() + 1, requestCount: 1 },
    update: { requestCount: { increment: 1 } },
  });

  return response;
}

function buildFullPrompt(agent: {
  systemPrompt: string;
  toneOfVoice: string;
  language: string;
  customPrompt: string | null;
}): string {
  let prompt = agent.systemPrompt;
  prompt += `\n\nTom de voz: ${agent.toneOfVoice}`;
  prompt += `\nIdioma: ${agent.language}`;
  if (agent.customPrompt) {
    prompt += `\nInstruções adicionais: ${agent.customPrompt}`;
  }
  return prompt;
}

async function callOpenAI(
  tenantId: string,
  model: string,
  systemPrompt: string,
  messages: { role: string; content: string }[],
  temperature = 0.7,
  toolkit: AiToolkit | null = null,
): Promise<string> {
  const openai = await getChatClient(tenantId, model);
  const history = buildMessages(systemPrompt, messages);
  for (let round = 0; ; round++) {
    const completion = await openai.chat.completions.create({
      ...chatParams(model, 1000, temperature),
      messages: history,
      ...(toolkit?.tools.length
        ? {
            tools: toolkit.tools.map((t) => ({ type: 'function' as const, function: t })),
            tool_choice: round < MAX_TOOL_ROUNDS ? ('auto' as const) : ('none' as const),
          }
        : {}),
    });
    const reply = completion.choices[0]?.message;
    if (!toolkit || !reply?.tool_calls?.length || round >= MAX_TOOL_ROUNDS) return stripThinking(reply?.content || '') || NO_ANSWER;

    // A mensagem volta inteira: no Gemini ela carrega a assinatura exigida na próxima rodada
    history.push(reply);
    for (const call of reply.tool_calls) {
      history.push({ role: 'tool', tool_call_id: call.id, content: await toolkit.execute(call.function.name, parseArgs(call.function.arguments)) });
    }
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

async function callAnthropic(
  tenantId: string,
  model: string,
  systemPrompt: string,
  messages: { role: string; content: string }[],
  temperature = 0.7,
  toolkit: AiToolkit | null = null,
): Promise<string> {
  const anthropic = await getAnthropicClient(tenantId);
  const actualModel = MODEL_MAP[model] || model;
  const apiMessages: Anthropic.MessageParam[] = messages
    .filter((m) => m.role !== 'system')
    .slice(-MAX_CONTEXT_MESSAGES)
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' as const : 'user' as const,
      content: m.content,
    }));

  for (let round = 0; ; round++) {
    const response = await anthropic.messages.create({
      model: actualModel,
      max_tokens: 1000,
      // Anthropic aceita 0 a 1
      temperature: Math.min(temperature, 1),
      system: systemPrompt,
      messages: apiMessages,
      ...(toolkit?.tools.length
        ? { tools: toolkit.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as any })) }
        : {}),
    });
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
    const calls = response.content.flatMap((b) => (b.type === 'tool_use' ? [b] : []));
    if (!toolkit || calls.length === 0 || round >= MAX_TOOL_ROUNDS) return text || NO_ANSWER;

    apiMessages.push({ role: 'assistant', content: response.content as any });
    const results: any[] = [];
    for (const call of calls) {
      results.push({ type: 'tool_result', tool_use_id: call.id, content: await toolkit.execute(call.name, (call.input ?? {}) as Record<string, unknown>) });
    }
    if (round === MAX_TOOL_ROUNDS - 1) results.push({ type: 'text', text: 'Agora responda ao cliente em texto, sem usar mais ferramentas.' });
    apiMessages.push({ role: 'user', content: results });
  }
}

/**
 * Lê uma imagem (ou o texto de um PDF) e devolve o JSON pedido nas instruções.
 * Usa a mesma IA do agente. Retorna null quando a resposta não é um JSON.
 */
export async function readJsonFromMedia(
  tenantId: string,
  model: string,
  instructions: string,
  input: { imageBase64: string; mimetype: 'image/jpeg' } | { text: string },
): Promise<unknown> {
  const actualModel = MODEL_MAP[model] || model;
  const provider = compatProviderOf(model);
  let raw: string;
  if (model.startsWith('claude')) {
    const anthropic = await getAnthropicClient(tenantId);
    const res = await anthropic.messages.create({
      model: actualModel, max_tokens: 600, temperature: 0, system: instructions,
      messages: [{
        role: 'user',
        content: 'text' in input
          ? input.text
          : [{ type: 'image', source: { type: 'base64', media_type: input.mimetype, data: input.imageBase64 } }],
      }],
    });
    raw = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  } else {
    const openai = await getChatClient(tenantId, model);
    const res = await openai.chat.completions.create({
      ...chatParams(model, 600, 0),
      ...(provider && !COMPAT[provider].jsonMode ? {} : { response_format: { type: 'json_object' as const } }),
      messages: [
        { role: 'system', content: instructions },
        {
          role: 'user',
          content: 'text' in input
            ? input.text
            : [{ type: 'image_url', image_url: { url: `data:${input.mimetype};base64,${input.imageBase64}` } }],
        },
      ],
    });
    raw = stripThinking(res.choices[0]?.message?.content || '');
  }
  try {
    return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}

export async function testAgent(
  agentId: string,
  tenantId: string,
  testMessage: string
): Promise<string> {
  // Testar NÃO ativa o agente: rascunhos/inativos podem ser testados
  try {
    return await generateResponse(agentId, tenantId, [{ role: 'user', content: testMessage }], { allowInactive: true });
  } catch (err) {
    throw toFriendlyAiError(err);
  }
}

export { MODEL_MAP };
