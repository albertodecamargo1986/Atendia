/** Recusa de comprovante: o cliente é avisado uma vez, pela fila normal, com o motivo. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ review: vi.fn(), queue: vi.fn(), route: vi.fn() }));
vi.mock('../lib/prisma.js', () => ({ default: {} }));
vi.mock('../services/ai.service.js', () => ({ readJsonFromMedia: vi.fn() }));
vi.mock('../services/booking.service.js', () => ({ reviewReceipt: m.review, bookingChanged: vi.fn(), recomputePayment: vi.fn(), withTenantLock: vi.fn() }));
vi.mock('../services/whatsapp.service.js', () => ({ queueAutomatedMessage: m.queue, resolveConversationRoute: m.route }));

import { reviewReceiptAndNotify } from '../services/receipt.service.js';

const refuse = (o: object = {}) => reviewReceiptAndNotify('t1', 'r1', { accept: false, notify: true, reason: 'O Pix não caiu na conta.', ...o });

beforeEach(() => {
  vi.clearAllMocks();
  m.review.mockResolvedValue({ booking: { guestName: 'João Silva', number: 7 }, receipt: { conversationId: 'cv1' }, wasRejected: false });
  m.route.mockResolvedValue({ sessionId: 's1', jid: '55@s' });
});

describe('recusa de comprovante', () => {
  it('avisa o cliente com o motivo, na mesma conversa', async () => {
    expect((await refuse()).notified).toBe(true);
    expect(m.queue).toHaveBeenCalledTimes(1);
    expect(m.queue.mock.calls[0][0]).toMatchObject({ tenantId: 't1', conversationId: 'cv1', sessionId: 's1', jid: '55@s', content: expect.stringContaining('Motivo: O Pix não caiu na conta.') });
  });
  it('sem motivo não recusa nem envia', async () => {
    await expect(refuse({ reason: ' ' })).rejects.toThrow(/motivo/);
    expect(m.review).not.toHaveBeenCalled();
  });
  it('não envia ao aceitar, sem pedir aviso, em clique repetido ou fora do WhatsApp', async () => {
    await refuse({ accept: true });
    await refuse({ notify: false });
    m.review.mockResolvedValueOnce({ booking: null, receipt: { conversationId: 'cv1' }, wasRejected: true });
    await refuse();
    m.review.mockResolvedValueOnce({ booking: null, receipt: { conversationId: null }, wasRejected: false });
    await refuse();
    m.route.mockResolvedValueOnce(null);
    await refuse();
    expect(m.queue).not.toHaveBeenCalled();
  });
  it('falha no aviso não desfaz a recusa', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.queue.mockRejectedValueOnce(new Error('fila fora'));
    expect((await refuse()).notified).toBe(false);
  });
});
