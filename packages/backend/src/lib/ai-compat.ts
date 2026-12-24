/**
 * IAs que falam o mesmo formato da OpenAI, em outro endereço.
 * Para acrescentar uma: item aqui, valor em ApiKeyProvider (schema + migration) e texto no painel.
 */
export type CompatProvider = 'GEMINI' | 'GROQ' | 'OPENROUTER' | 'NVIDIA';

interface CompatInfo {
  name: string;
  baseURL: string;
  /** Início do modelo gravado no agente */
  prefix: string;
  /** O prefixo é só nosso (não faz parte do nome do modelo no provedor) */
  stripPrefix: boolean;
  /** Folga em max_tokens quando o modelo raciocina antes de responder */
  reasoningTokens: number;
  /** Parâmetros próprios do provedor */
  extra: Record<string, unknown>;
  temperature: boolean;
  jsonMode: boolean;
}

export const COMPAT: Record<CompatProvider, CompatInfo> = {
  GEMINI: {
    name: 'Google Gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', prefix: 'gemini-', stripPrefix: false,
    reasoningTokens: 4000, extra: { reasoning_effort: 'low' }, temperature: false, jsonMode: true,
  },
  GROQ: {
    name: 'Groq', baseURL: 'https://api.groq.com/openai/v1', prefix: 'groq:', stripPrefix: true,
    // O limite grátis conta tokens por minuto: sem raciocínio e sem folga
    reasoningTokens: 0, extra: { reasoning_effort: 'none' }, temperature: true, jsonMode: true,
  },
  OPENROUTER: {
    name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', prefix: 'openrouter:', stripPrefix: true,
    reasoningTokens: 4000, extra: {}, temperature: true, jsonMode: false,
  },
  NVIDIA: {
    name: 'NVIDIA', baseURL: 'https://integrate.api.nvidia.com/v1', prefix: 'nvidia:', stripPrefix: true,
    reasoningTokens: 0, extra: { chat_template_kwargs: { enable_thinking: false } }, temperature: true, jsonMode: false,
  },
};

/** Todos leem imagem (comprovantes) e usam ferramentas (reservas). */
export const COMPAT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-helium',
  'groq:qwen/qwen3.8-27b',
  'openrouter:openrouter/free',
  'nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b',
] as const;

export function compatProviderOf(model: string): CompatProvider | null {
  return (Object.keys(COMPAT) as CompatProvider[]).find((p) => model.startsWith(COMPAT[p].prefix)) ?? null;
}
