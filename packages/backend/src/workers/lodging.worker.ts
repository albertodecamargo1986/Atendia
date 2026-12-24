import { Worker } from 'bullmq';
import redis from '../lib/redis.js';
import { processConversationReceipts } from '../services/receipt.service.js';
import { syncTenant } from '../services/google-lodging.service.js';

export function startLodgingWorker() {
  const worker = new Worker('lodging', async (job) => {
    const { tenantId, conversationId } = job.data as { tenantId: string; conversationId?: string };
    if (job.name === 'receipts' && conversationId) return processConversationReceipts(tenantId, conversationId);
    if (job.name === 'google-sync') return syncTenant(tenantId);
  }, {
    connection: redis as any,
    // Um por vez: duas atualizações juntas criariam duas agendas/planilhas
    concurrency: 1,
    lockDuration: 180_000,
  });
  worker.on('failed', (job, err) => console.error(`[Reservas] ${job?.name} falhou:`, err.message));
  worker.on('error', (err) => console.error('Lodging Worker error:', err.message));
  return worker;
}
