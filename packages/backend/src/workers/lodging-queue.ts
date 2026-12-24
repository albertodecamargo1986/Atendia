/** Fila das reservas: conferência de comprovantes e atualização do Google. */
import { Queue } from 'bullmq';
import redis from '../lib/redis.js';

let queue: Queue | null = null;

export function lodgingQueue(): Queue {
  queue ??= new Queue('lodging', {
    connection: redis as any,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: { count: 100 },
    },
  });
  return queue;
}

const SYNC_WINDOW_MS = 5_000;

/** Junta as alterações de cada 5 s numa atualização só (que roda depois da janela fechar). */
export async function queueGoogleSync(tenantId: string) {
  try {
    await lodgingQueue().add('google-sync', { tenantId }, {
      jobId: `gsync-${tenantId}-${Math.floor(Date.now() / SYNC_WINDOW_MS)}`,
      delay: SYNC_WINDOW_MS + 1_000,
    });
  } catch (err: any) {
    console.error('Falha ao agendar atualização do Google:', err?.message);
  }
}

/** Reserva de segurança: se a IA não responder a conversa (humano atendendo, fora do horário), lê o comprovante assim mesmo. */
export async function queueReceiptCheck(tenantId: string, conversationId: string, messageId: string) {
  await lodgingQueue().add('receipts', { tenantId, conversationId }, { jobId: `receipt-${messageId}`, delay: 90_000 });
}
