import { AppError } from './errors.js';

/** Traduz a recusa da OpenAI, Anthropic, Google ou ElevenLabs para uma frase que a pessoa entende. */
export function aiErrorMessage(err: any): string | null {
  const status = typeof err?.status === 'number' ? err.status : null;
  const text = `${err?.code ?? ''} ${err?.message ?? ''}`.toLowerCase();
  if (/no credits|credit_balance|insufficient_quota|exceeded your current quota|credit balance is too low|billing/.test(text) || status === 402) {
    return 'A conta da IA está sem crédito. Coloque crédito no site do provedor ou escolha outro modelo no agente.';
  }
  if (status === 401 || status === 403 || /api key not valid|valid api key|invalid.api.key/.test(text)) {
    return 'A chave da IA não foi aceita. Confira a chave em Configurações > Chave da IA.';
  }
  if (status === 429) return 'Limite de uso da IA atingido. Espere um pouco e tente de novo, ou confira o plano da conta.';
  if (status === 404) return 'Este modelo não está disponível na sua conta. Escolha outro modelo no agente.';
  if (status !== null && status >= 500) return 'A IA está fora do ar no momento. Tente de novo em alguns minutos.';
  if (status === 400) return 'A IA recusou o pedido. Confira a chave em Configurações > Chave da IA e o modelo do agente.';
  if (/timed? ?out|connection error/.test(text)) return 'A IA demorou demais para responder. Tente de novo.';
  return null;
}

export function toFriendlyAiError(err: unknown): unknown {
  if (err instanceof AppError) return err;
  const message = aiErrorMessage(err);
  return message ? new AppError(message, 'AI_PROVIDER_ERROR', 422) : err;
}
