/** Reservas: conferência do Pix, limites do robô, ferramentas da IA e dados enviados ao Google. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, svc } = vi.hoisted(() => ({
  mockPrisma: {
    lodgingSettings: { findUnique: vi.fn() },
    booking: { findMany: vi.fn() },
  },
  svc: {
    availableRooms: vi.fn(), cancelBooking: vi.fn(), createBooking: vi.fn(), listMedia: vi.fn(), listRooms: vi.fn(),
    updateBooking: vi.fn(), serializeBooking: (b: any) => b,
  },
}));
vi.mock('../lib/prisma.js', () => ({ default: mockPrisma }));
vi.mock('../lib/redis.js', () => ({ default: {} }));
vi.mock('../services/booking.service.js', () => svc);

import {
  STAFF_ONLY_REASONS, addDays, brl, checkReceipt, contactMessage, customerReason, dayString, firstFullNight, holderNameMatches, parseDay, paymentStatusFor, pixKeyMatches, rejectionMessage, todayString,
  type ReceiptReading,
} from '../lib/booking-rules.js';
import { buildBookingToolkit } from '../services/booking-agent.service.js';
import { calendarEvent, monthRows } from '../services/google-lodging.service.js';

const KEY = '11987654321';
const today = todayString();
const inDays = (n: number) => dayString(addDays(parseDay(today)!, n));

describe('datas e valores', () => {
  it('recusa data que não existe e formata em reais', () => {
    expect(parseDay('2026-02-31')).toBeNull();
    expect(parseDay('24/12/2026')).toBeNull();
    expect(brl(1234.5)).toBe('R$ 1.234,50');
  });
  it('"hoje" segue o fuso do Brasil, não o do servidor', () => {
    expect(todayString(new Date('2026-12-25T01:30:00Z'))).toBe('2026-12-24');
  });
  it('situação do pagamento', () => {
    expect(paymentStatusFor(10000, 0)).toBe('PENDING');
    expect(paymentStatusFor(10000, 9999)).toBe('PARTIAL');
    expect(paymentStatusFor(10000, 10000)).toBe('PAID');
  });
});

describe('chave Pix do comprovante', () => {
  it.each(['11987654321', '(11) 98765-4321', '+55 11 98765-4321', '(11) •••••-4321', '+5511*****4321'])('aceita %s', (k) => {
    expect(pixKeyMatches(k, KEY)).toBe(true);
  });
  it.each(['11987654322', '(11) •••••-4322', '***********', '4321', '', '***.654.321-**'])('recusa %s', (k) => {
    expect(pixKeyMatches(k, KEY)).toBe(false);
  });
  it('e-mail precisa ser idêntico', () => {
    expect(pixKeyMatches('A@b.com', 'a@b.com')).toBe(true);
    expect(pixKeyMatches('x@b.com', 'a@b.com')).toBe(false);
  });
  it('nome do recebedor: primeiro nome + um sobrenome', () => {
    expect(holderNameMatches('ANA PAULA DE SOUZA', 'Ana Souza')).toBe(true);
    expect(holderNameMatches('Ana Lima', 'Ana Souza')).toBe(false);
    expect(holderNameMatches('Ana', 'Ana')).toBe(false);
  });
});

describe('vagas', () => {
  const d = (n: number) => parseDay(inDays(n))!;
  const stay = (a: number, b: number) => ({ checkInDate: d(a), checkOutDate: d(b) });
  it('acha a noite lotada; saída e entrada no mesmo dia não se chocam', () => {
    expect(firstFullNight([stay(1, 3)], d(3), d(5), 1)).toBeNull();
    expect(firstFullNight([stay(1, 4)], d(3), d(5), 1)).toEqual(d(3));
    expect(firstFullNight([stay(1, 2), stay(2, 4)], d(1), d(4), 2)).toBeNull();
    expect(firstFullNight([stay(1, 3), stay(2, 4)], d(1), d(4), 2)).toEqual(d(2));
  });
});

describe('checkReceipt', () => {
  const reading: ReceiptReading = {
    isReceipt: true, completed: true, amount: 300, recipientKey: '(11) •••••-4321', recipientName: 'Ana Souza', payerName: 'João',
    paidAt: today, transactionId: 'E1234567820261224',
  };
  const run = (r: Partial<ReceiptReading> = {}, o: object = {}) => checkReceipt({
    reading: { ...reading, ...r }, pixKey: KEY, pixHolderName: '', remainingCents: 30000, bookingCreatedDay: today, today, alreadyUsed: false, ...o,
  });
  it('tudo certo → aceito (total ou sinal)', () => {
    expect(run().ok).toBe(true);
    expect(run({ amount: 100 }).ok).toBe(true);
  });
  it.each([
    ['repetido', {}, { alreadyUsed: true }],
    ['agendado', { completed: false }, {}],
    ['sem valor', { amount: null }, {}],
    ['outra chave', { recipientKey: '(21) 99999-0000' }, {}],
    ['sem recebedor', { recipientKey: '', recipientName: '' }, {}],
    ['antigo', { paidAt: inDays(-10) }, {}],
    ['data no futuro', { paidAt: inDays(1) }, {}],
    ['sem data', { paidAt: '' }, {}],
    ['sem código', { transactionId: '' }, {}],
    ['valor maior', { amount: 301 }, {}],
    ['já paga', {}, { remainingCents: 0 }],
    ['sem chave cadastrada', {}, { pixKey: '' }],
  ])('%s → vai para conferência de uma pessoa', (_n, r, o) => {
    const c = run(r, o);
    expect(c.ok).toBe(false);
    expect(c.reason).not.toBe('');
  });
  it('valor diferente aparece no motivo junto com o outro problema', () => {
    expect(run({ amount: 150, recipientKey: '(21) 99999-0000' }).reason).toBe('A chave Pix do comprovante não é a da pousada. O comprovante é de R$ 150,00 e faltam R$ 300,00.');
    expect(run({ recipientKey: '(21) 99999-0000' }).reason).not.toMatch(/faltam/);
  });
  it('motivo interno da equipe nunca vai para o cliente', () => {
    for (const r of Object.values(STAFF_ONLY_REASONS)) expect(customerReason(r)).toBe('');
    expect(customerReason(run({ amount: 100 }, { pixKey: '' }).reason)).toBe('O comprovante é de R$ 100,00 e faltam R$ 300,00.');
  });
  it('mensagem da recusa traz nome, reserva e motivo', () => {
    const m = rejectionMessage({ guestName: 'João Silva', bookingNumber: 7, reason: 'O Pix não caiu na conta.' });
    expect(m).toMatch(/^Oi, João! .*reserva nº 7/);
    expect(m).toContain('Motivo: O Pix não caiu na conta.');
  });
  it('chave visível errada derruba mesmo com o nome certo', () => {
    expect(run({ recipientKey: '21999990000' }, { pixHolderName: 'Ana Souza' }).ok).toBe(false);
  });
});

describe('ferramentas do robô', () => {
  const conv = { id: 'cv1', contactId: 'ct1', contactPhone: '5511999990000' };
  const room = { id: 'r1', name: 'Quarto 1', description: '', dailyRate: 150, capacity: 2 };
  const booking = {
    id: 'b1', number: 7, guestName: 'João Silva', room: { id: 'r1', name: 'Quarto 1' }, guestsCount: 2, checkInDate: inDays(5), checkInTime: '14:00',
    checkOutDate: inDays(7), checkOutTime: '12:00', nights: 2, dailyRate: 150, totalAmount: 300, amountPaid: 0, paymentStatus: 'PENDING', receipts: [],
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.lodgingSettings.findUnique.mockResolvedValue({ botEnabled: true, name: 'P', pixKey: KEY, pixHolderName: '', defaultCheckIn: '14:00', defaultCheckOut: '12:00' });
    mockPrisma.booking.findMany.mockResolvedValue([]);
    svc.listRooms.mockResolvedValue([room]);
    svc.listMedia.mockResolvedValue(['a', 'b', 'c', 'd'].map((id) => ({ id, title: `Foto ${id}`, description: '', mediaUrl: `/uploads/t/${id}.jpg`, mediaType: 'IMAGE', mimetype: 'image/jpeg', room: null })));
    svc.createBooking.mockResolvedValue(booking);
  });

  it('desligado ou sem cadastro → sem ferramentas', async () => {
    mockPrisma.lodgingSettings.findUnique.mockResolvedValue(null);
    expect(await buildBookingToolkit('t1', conv)).toBeNull();
    mockPrisma.lodgingSettings.findUnique.mockResolvedValue({ botEnabled: false });
    expect(await buildBookingToolkit('t1', conv)).toBeNull();
  });

  it('preço e telefone ditados pela IA são ignorados', async () => {
    const kit = (await buildBookingToolkit('t1', conv))!;
    await kit.execute('criar_reserva', { entrada: inDays(5), saida: inDays(7), quarto: '1', nome: 'João Silva', dailyRate: 1, preco: 1, guestPhone: '999' });
    const [tenant, input, origin] = svc.createBooking.mock.calls[0];
    expect(tenant).toBe('t1');
    expect(input).toEqual({ checkInDate: inDays(5), checkOutDate: inDays(7), guestName: 'João Silva', roomId: 'r1', guestPhone: conv.contactPhone });
    expect(origin).toEqual({ actor: 'AI', contactId: 'ct1', conversationId: 'cv1' });
  });

  it('não reserva no passado, em quarto inexistente ou acima da lotação', async () => {
    const kit = (await buildBookingToolkit('t1', conv))!;
    const base = { entrada: inDays(5), saida: inDays(7), quarto: 'Quarto 1', nome: 'João Silva' };
    expect(await kit.execute('criar_reserva', { ...base, entrada: inDays(-1) })).toMatch(/já passou/);
    expect(await kit.execute('criar_reserva', { ...base, quarto: 'Suíte Real' })).toMatch(/não encontrado/);
    expect(await kit.execute('criar_reserva', { ...base, pessoas: 5 })).toMatch(/até 2/);
    expect(svc.createBooking).not.toHaveBeenCalled();
  });

  it('só mexe em reserva do próprio cliente', async () => {
    const kit = (await buildBookingToolkit('t1', conv))!;
    expect(await kit.execute('cancelar_reserva', { numero: 7 })).toMatch(/não encontrada/);
    expect(await kit.execute('alterar_reserva', { numero: 7, saida: inDays(8) })).toMatch(/não encontrada/);
    expect(mockPrisma.booking.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: 't1', OR: [{ conversationId: 'cv1' }, { contactId: 'ct1' }] });
    expect(svc.updateBooking).not.toHaveBeenCalled();
    expect(svc.cancelBooking).not.toHaveBeenCalled();
  });

  it('explica o problema do comprovante e a recusa; um novo substitui a recusa anterior', async () => {
    const withReceipts = async (receipts: object[]) => {
      mockPrisma.booking.findMany.mockResolvedValue([{ ...booking, receipts }]);
      return (await buildBookingToolkit('t1', conv))!.instructions;
    };
    const refused = { status: 'REJECTED', reason: 'O Pix não caiu na conta.' };
    expect(await withReceipts([{ status: 'REVIEW', reason: 'O Pix parece agendado ou não concluído.' }])).toContain('Problema encontrado: O Pix parece agendado');
    expect(await withReceipts([refused])).toContain('RECUSADO. Motivo: O Pix não caiu na conta.');
    expect(await withReceipts([{ status: 'REVIEW', reason: STAFF_ONLY_REASONS.noPixKey }, refused])).not.toMatch(/RECUSADO\.|Problema encontrado|não está cadastrada/);
  });

  it('não existe ferramenta para marcar como pago', async () => {
    const kit = (await buildBookingToolkit('t1', conv))!;
    expect(kit.tools.map((t) => t.name)).toEqual(['consultar_quartos', 'criar_reserva', 'alterar_reserva', 'cancelar_reserva', 'enviar_arquivos']);
  });

  it('passa o contato do responsável só quando está cadastrado, mesmo com as reservas desligadas', async () => {
    expect((await buildBookingToolkit('t1', conv))!.tools.some((t) => t.name === 'passar_contato')).toBe(false);
    mockPrisma.lodgingSettings.findUnique.mockResolvedValue({ botEnabled: false, contactName: 'Marina', contactPhone: '(11) 98765-4321' });
    const kit = (await buildBookingToolkit('t1', conv))!;
    expect(kit.tools.map((t) => t.name)).toEqual(['passar_contato']);
    expect(kit.instructions).not.toMatch(/98765/);
    expect(kit.pendingContact).toBe('');
    await kit.execute('passar_contato', {});
    expect(kit.pendingContact).toContain('Marina pelo WhatsApp (11) 98765-4321');
    expect(kit.pendingContact).toContain('https://wa.me/5511987654321');
  });
  it('telefone inválido não vira contato', () => {
    expect(contactMessage('Marina', '98765')).toBe('');
    expect(contactMessage('', '+55 11 98765-4321')).toMatch(/o responsável .*wa\.me\/5511987654321/s);
  });

  it('no máximo 3 arquivos por resposta, sem repetir', async () => {
    const kit = (await buildBookingToolkit('t1', conv))!;
    await kit.execute('enviar_arquivos', { numeros: [1, 1, 2, 99] });
    await kit.execute('enviar_arquivos', { numeros: [3, 4] });
    expect(kit.pendingMedia.map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });

  it('erro inesperado não vaza detalhes para a IA', async () => {
    svc.createBooking.mockRejectedValue(new Error('senha do banco'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kit = (await buildBookingToolkit('t1', conv))!;
    const out = await kit.execute('criar_reserva', { entrada: inDays(5), saida: inDays(7), quarto: 'Quarto 1', nome: 'João Silva' });
    expect(out).not.toMatch(/senha/);
  });
});

describe('Google', () => {
  const b: any = {
    id: '0f8fad5b-d9cb-469f-a165-70867728950e', number: 3, guestName: '=HYPERLINK("x")', guestPhone: '', guestsCount: 2, room: { name: 'Quarto 1' },
    checkInDate: parseDay('2026-12-24'), checkInTime: '14:00', checkOutDate: parseDay('2026-12-26'), checkOutTime: '12:00',
    dailyRate: 150, totalAmount: 300, amountPaid: 100, paymentStatus: 'PARTIAL', notes: '',
  };
  it('evento com id fixo da reserva e horário do Brasil', () => {
    const e = calendarEvent(b);
    expect(e.id).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(e.start).toEqual({ dateTime: '2026-12-24T14:00:00', timeZone: 'America/Sao_Paulo' });
    expect(e.summary).toContain('FALTAM R$ 200,00');
  });
  it('planilha com total do mês', () => {
    const rows = monthRows('Pousada', 'DEZEMBRO 2026', [b, b]);
    expect(rows[3].slice(3, 12)).toEqual(['Quarto 1', '24/12', '14:00', '26/12', '12:00', 2, 150, 300, 100]);
    expect(rows.at(-1)!.slice(9)).toEqual(['TOTAL DO MÊS', 600, 200]);
  });
});
