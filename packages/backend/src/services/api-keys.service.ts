import prisma from '../lib/prisma.js';
import { NotFoundError } from '../lib/errors.js';
import { encryptSecret, decryptSecret } from '../lib/secret-box.js';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { aiErrorMessage } from '../lib/ai-errors.js';
import { COMPAT, COMPAT_MODELS } from '../lib/ai-compat.js';
import { GEMINI_API } from '../lib/gemini.js';

export const AI_PROVIDERS = ['OPENAI', 'ANTHROPIC', 'GEMINI', 'GROQ', 'OPENROUTER', 'NVIDIA', 'ELEVENLABS'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];
const NVIDIA_MODEL = COMPAT_MODELS.find((m) => m.startsWith(COMPAT.NVIDIA.prefix))!;

const ENCRYPTION_KEY = process.env.SESSION_ENCRYPTION_KEY;
if (!ENCRYPTION_KEY) {
  throw new Error('SESSION_ENCRYPTION_KEY is required. Set it in your .env file.');
}
// Cifragem compartilhada (mesmo esquema AES de sempre) — também usada pelo WhatsApp oficial (Cloud API)
const encrypt = encryptSecret;
const decrypt = decryptSecret;

export async function listApiKeys(tenantId: string) {
  const keys = await prisma.tenantApiKey.findMany({
    where: { tenantId },
    select: {
      id: true,
      provider: true,
      isValid: true,
      lastTestedAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  return keys;
}

export async function getDecryptedKey(tenantId: string, provider: AiProvider): Promise<string | null> {
  const record = await prisma.tenantApiKey.findUnique({
    where: { tenantId_provider: { tenantId, provider } },
  });
  if (!record) return null;
  try {
    return decrypt(record.keyEnc);
  } catch {
    return null;
  }
}

export async function saveApiKey(tenantId: string, provider: AiProvider, key: string) {
  const keyEnc = encrypt(key);

  const result = await prisma.tenantApiKey.upsert({
    where: { tenantId_provider: { tenantId, provider } },
    update: { keyEnc, isValid: false, lastTestedAt: null },
    create: { tenantId, provider, keyEnc, isValid: false },
  });

  const testResult = await testApiKey(provider, key);

  await prisma.tenantApiKey.update({
    where: { id: result.id },
    data: { isValid: testResult.valid, lastTestedAt: new Date() },
  });

  return {
    id: result.id,
    provider,
    isValid: testResult.valid,
    error: testResult.error,
    lastTestedAt: new Date(),
  };
}

export async function deleteApiKey(tenantId: string, provider: AiProvider) {
  await prisma.tenantApiKey.delete({
    where: { tenantId_provider: { tenantId, provider } },
  });
}

export async function testApiKey(provider: AiProvider, key: string): Promise<{ valid: boolean; error?: string }> {
  try {
    if (provider === 'OPENAI') {
      const openai = new OpenAI({ apiKey: key, timeout: 10000 });
      // Pedido mínimo de verdade: listar modelos funciona até em conta sem crédito
      await openai.chat.completions.create({ model: 'gpt-4o-mini', max_tokens: 5, messages: [{ role: 'user', content: 'Oi' }] });
      return { valid: true };
    } else if (provider === 'GEMINI') {
      // Listar modelos valida a chave sem gastar nada. A chave vai no cabeçalho, nunca na URL.
      const res = await fetch(`${GEMINI_API}/models?pageSize=1`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { valid: false, error: `O Google recusou a chave (código ${res.status})` };
      return { valid: true };
    } else if (provider === 'GROQ' || provider === 'OPENROUTER') {
      // Conferem a chave sem gastar o limite grátis do dia
      const url = provider === 'GROQ' ? `${COMPAT.GROQ.baseURL}/models` : `${COMPAT.OPENROUTER.baseURL}/key`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { valid: false, error: `O provedor recusou a chave (código ${res.status})` };
      return { valid: true };
    } else if (provider === 'NVIDIA') {
      // A lista de modelos da NVIDIA é pública: só um pedido de verdade confere a chave
      const nvidia = new OpenAI({ apiKey: key, baseURL: COMPAT.NVIDIA.baseURL, timeout: 20_000 });
      await nvidia.chat.completions.create({
        model: NVIDIA_MODEL.slice(COMPAT.NVIDIA.prefix.length), max_tokens: 5, messages: [{ role: 'user', content: 'Oi' }],
      });
      return { valid: true };
    } else if (provider === 'ELEVENLABS') {
      const res = await fetch('https://api.elevenlabs.io/v1/user', {
        headers: { 'xi-api-key': key },
      });
        if (!res.ok) return { valid: false, error: `ElevenLabs API returned ${res.status}` };
      return { valid: true };
    } else {
      const anthropic = new Anthropic({ apiKey: key, timeout: 10000 });
      await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 5,
        messages: [{ role: 'user', content: 'Hi' }],
      });
      return { valid: true };
    }
  } catch (err: any) {
    return { valid: false, error: aiErrorMessage(err) ?? 'Não consegui falar com o provedor da IA agora' };
  }
}

export async function testExistingKey(tenantId: string, provider: AiProvider) {
  const record = await prisma.tenantApiKey.findUnique({
    where: { tenantId_provider: { tenantId, provider } },
  });
  if (!record) throw new NotFoundError('API Key', tenantId);

  const key = decrypt(record.keyEnc);
  const result = await testApiKey(provider, key);

  await prisma.tenantApiKey.update({
    where: { id: record.id },
    data: { isValid: result.valid, lastTestedAt: new Date() },
  });

  return result;
}
