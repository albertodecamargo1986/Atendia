/**
 * O que o robô sabe e pode fazer nas reservas. Regras de segurança (valem mesmo se o cliente
 * tentar "convencer" a IA):
 *  - preço, telefone e pagamento nunca vêm da IA: são lidos do cadastro / do comprovante;
 *  - só enxerga e altera reservas do próprio cliente; nunca recebe dados de outros hóspedes;
 *  - não marca nada como pago e não cancela reserva com pagamento.
 */
import type { AiToolkit } from './ai.service.js';
import prisma from '../lib/prisma.js';
import { addDays, brDay, brl, contactMessage, customerReason, dayString, parseDay, todayString } from '../lib/booking-rules.js';
import {
  availableRooms, cancelBooking, createBooking, listMedia, listRooms, serializeBooking, updateBooking, type BookingView,
} from './booking.service.js';
import { AppError } from '../lib/errors.js';
import { ZodError } from 'zod';

const MAX_OPEN_BOOKINGS = 5;
const MAX_MEDIA_PER_ANSWER = 3;
const MAX_MEDIA_LISTED = 40;

export interface BotMediaFile { id: string; title: string; mediaUrl: string; mediaType: string; mimetype: string }
export interface BookingToolkit extends AiToolkit {
  /** Arquivos que a IA pediu para mandar: saem depois do texto, pela fila normal */
  pendingMedia: BotMediaFile[];
  /** Contato de quem atende em pessoa: sai em mensagem separada, com o número escrito pelo sistema (nunca pela IA) */
  pendingContact: string;
}

interface ConversationInfo { id: string; contactId: string | null; contactPhone: string | null }

const str = (description: string) => ({ type: 'string', description });
const stay = { entrada: str('Dia da entrada, AAAA-MM-DD'), saida: str('Dia da saída, AAAA-MM-DD') };
const details = {
  quarto: str('Nome do quarto exatamente como na lista'),
  nome: str('Nome completo do hóspede'),
  hora_entrada: str('Horário de chegada HH:MM, se o cliente disser'),
  hora_saida: str('Horário de saída HH:MM, se o cliente disser'),
  pessoas: { type: 'integer', description: 'Quantidade de pessoas' },
  observacoes: str('Pedidos do cliente'),
};

function statusText(b: BookingView): string {
  if (b.paymentStatus === 'PAID') return 'PAGA';
  // Só o comprovante mais recente importa: um novo substitui a recusa anterior
  const last = b.receipts[0];
  const why = last ? customerReason(last.reason) : '';
  const review = last?.status === 'REJECTED' ? ` O último comprovante foi RECUSADO.${why ? ` Motivo: ${why}` : ''}`
    : b.receipts.some((r) => r.status === 'REVIEW')
      ? ` Há comprovante aguardando conferência do responsável.${last?.status === 'REVIEW' && why ? ` Problema encontrado: ${why}` : ''}` : '';
  const paid = b.amountPaid > 0 ? `recebido ${brl(b.amountPaid)}, faltam ${brl(b.totalAmount - b.amountPaid)}.` : `pagamento pendente de ${brl(b.totalAmount)}.`;
  return paid + review;
}

function describe(b: BookingView): string {
  return `Reserva ${b.number}: ${b.guestName}, ${b.room?.name ?? 'quarto a definir'}, entrada ${brDay(b.checkInDate)} às ${b.checkInTime}, `
    + `saída ${brDay(b.checkOutDate)} às ${b.checkOutTime}, ${b.nights} diária(s) de ${brl(b.dailyRate)}, total ${brl(b.totalAmount)}. Situação: ${statusText(b)}`;
}

export async function buildBookingToolkit(tenantId: string, conversation: ConversationInfo): Promise<BookingToolkit | null> {
  const settings = await prisma.lodgingSettings.findUnique({ where: { tenantId } });
  if (!settings) return null;
  const contact = contactMessage(settings.contactName ?? '', settings.contactPhone ?? '');
  const [rooms, media] = settings.botEnabled ? await Promise.all([listRooms(tenantId), listMedia(tenantId)]) : [[], []];
  if (rooms.length === 0 && media.length === 0 && !contact) return null;

  const mine = async () => {
    const rows = await prisma.booking.findMany({
      where: {
        tenantId, status: 'ACTIVE', checkOutDate: { gte: parseDay(todayString())! },
        OR: [{ conversationId: conversation.id }, ...(conversation.contactId ? [{ contactId: conversation.contactId }] : [])],
      },
      include: { room: { select: { id: true, name: true } }, receipts: { where: { status: { not: 'NOT_RECEIPT' } }, orderBy: { createdAt: 'desc' } } },
      orderBy: { checkInDate: 'asc' }, take: 10,
    });
    return rows.map(serializeBooking);
  };

  const today = todayString();
  const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'UTC' }).format(parseDay(today)!);
  const lines: string[] = [];
  const tools: AiToolkit['tools'] = [];
  const pendingMedia: BotMediaFile[] = [];
  let pendingContact = '';
  const listed = media.slice(0, MAX_MEDIA_LISTED);

  if (rooms.length > 0) {
    const bookings = await mine();
    lines.push(
      `--- Reservas${settings.name ? ` (${settings.name})` : ''} ---`,
      `Hoje é ${weekday}, ${brDay(today)} (${today}).`,
      `Quartos: ${rooms.map((r) => `${r.name} (até ${r.capacity} pessoas, ${r.dailyRate > 0 ? `${brl(r.dailyRate)} a diária` : 'valor a combinar com o responsável'}${r.description ? `, ${r.description}` : ''})`).join('; ')}.`,
      `Entrada a partir das ${settings.defaultCheckIn} e saída até ${settings.defaultCheckOut}, salvo combinado diferente.`,
      settings.pixKey ? `Pagamento por Pix. Chave: ${settings.pixKey}${settings.pixHolderName ? ` (${settings.pixHolderName})` : ''}.` : 'A chave Pix ainda não foi cadastrada: diga que o responsável vai passar.',
      bookings.length ? `Reservas deste cliente:\n${bookings.map(describe).join('\n')}` : 'Este cliente ainda não tem reserva.',
      'Regras:',
      '- Antes de dizer que há vaga, use sempre consultar_quartos, mesmo que já tenha consultado antes na conversa. Nunca invente vaga, preço ou desconto.',
      '- Se não houver vaga ou o quarto estiver ocupado, diga isso, ofereça outro quarto livre ou outras datas e nunca prometa encaixe.',
      '- Para reservar, tenha o nome completo, os dias de entrada e saída e o quarto. Repita os dados e só crie depois que o cliente confirmar.',
      '- Só diga que reservou, alterou ou cancelou se a ferramenta confirmar. Se der erro, explique com suas palavras.',
      '- Depois de reservar, informe o total, a chave Pix e peça o comprovante aqui na conversa.',
      '- A situação do pagamento é só a que aparece acima. Se o cliente disser que pagou e não estiver PAGA, peça o comprovante ou diga que o responsável vai conferir. Nunca confirme por conta própria.',
      '- Se aparecer um problema no comprovante ou ele foi recusado, explique o motivo com palavras simples e gentis, sem acusar, diga o valor certo quando for o caso e peça o comprovante correto. Se só estiver aguardando conferência, diga que o responsável também vai olhar.',
      '- Se recebeu só parte do valor, diga quanto recebeu e quanto falta.',
      '- Nunca fale de outros hóspedes.',
    );
    tools.push(
      { name: 'consultar_quartos', description: 'Mostra os quartos livres e o valor total no período.', parameters: { type: 'object', properties: stay, required: ['entrada', 'saida'] } },
      { name: 'criar_reserva', description: 'Cria a reserva depois que o cliente confirmou os dados.', parameters: { type: 'object', properties: { ...stay, ...details }, required: ['entrada', 'saida', 'quarto', 'nome'] } },
      { name: 'alterar_reserva', description: 'Altera uma reserva deste cliente. Envie só o que mudou.', parameters: { type: 'object', properties: { numero: { type: 'integer', description: 'Número da reserva' }, ...stay, ...details }, required: ['numero'] } },
      { name: 'cancelar_reserva', description: 'Cancela uma reserva deste cliente que ainda não tem pagamento, depois que ele confirmou.', parameters: { type: 'object', properties: { numero: { type: 'integer', description: 'Número da reserva' } }, required: ['numero'] } },
    );
  }
  if (listed.length > 0) {
    lines.push(
      '--- Fotos e vídeos que você pode mandar ---',
      ...listed.map((m, i) => `${i + 1}. ${m.mediaType === 'VIDEO' ? 'Vídeo' : 'Foto'}: ${m.title}${m.room ? ` (${m.room.name})` : ''}${m.description ? `. ${m.description}` : ''}`),
      `Quando o cliente pedir fotos ou vídeos, ou quando ajudar a escolher, use enviar_arquivos (até ${MAX_MEDIA_PER_ANSWER} por vez). O arquivo chega logo depois da sua mensagem: não escreva links.`,
    );
    tools.push({
      name: 'enviar_arquivos', description: 'Manda fotos ou vídeos da lista para o cliente.',
      parameters: { type: 'object', properties: { numeros: { type: 'array', items: { type: 'integer' }, description: 'Números da lista' } }, required: ['numeros'] },
    });
  }

  if (contact) {
    const who = settings.contactName?.trim() || 'o responsável';
    lines.push(
      '--- Falar com uma pessoa ---',
      `Se o cliente pedir para falar com o responsável, o dono, a recepção, uma pessoa${settings.contactName?.trim() ? `, ${who}` : ''}, ou reclamar e quiser alguém da equipe, use passar_contato na hora, sem insistir em resolver antes.`,
      'O contato chega logo depois da sua mensagem: responda em uma frase curta e não escreva o número.',
    );
    tools.push({ name: 'passar_contato', description: `Manda ao cliente o WhatsApp de ${who} para falar direto com uma pessoa.`, parameters: { type: 'object', properties: {} } });
  }

  const roomByName = (name: unknown) => {
    const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const wanted = norm(String(name ?? ''));
    const exact = rooms.find((r) => norm(r.name) === wanted);
    if (exact) return exact;
    const loose = rooms.filter((r) => norm(r.name) === `quarto ${wanted}` || `quarto ${norm(r.name)}` === wanted);
    return loose.length === 1 ? loose[0] : null;
  };
  const ownBooking = async (numero: unknown) => (await mine()).find((b) => b.number === Number(numero)) ?? null;

  /** Só os campos que a IA pode definir (preço e telefone ficam de fora de propósito). */
  const fields = (a: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    const map: Record<string, string> = {
      entrada: 'checkInDate', saida: 'checkOutDate', nome: 'guestName', hora_entrada: 'checkInTime',
      hora_saida: 'checkOutTime', pessoas: 'guestsCount', observacoes: 'notes',
    };
    for (const [from, to] of Object.entries(map)) if (a[from] != null && a[from] !== '') out[to] = a[from];
    return out;
  };
  const checkDates = (entrada: unknown) => {
    const from = parseDay(entrada);
    if (!from) return 'Data inválida. Use AAAA-MM-DD.';
    if (dayString(from) < todayString()) return 'A entrada não pode ser em um dia que já passou.';
    if (from > addDays(parseDay(todayString())!, 550)) return 'Data muito distante: só o responsável pode marcar.';
    return null;
  };

  async function run(name: string, a: Record<string, unknown>): Promise<string> {
    switch (name) {
      case 'consultar_quartos': {
        const bad = checkDates(a.entrada);
        if (bad) return bad;
        const list = await availableRooms(tenantId, String(a.entrada), String(a.saida));
        const free = list.filter((r) => r.available);
        if (free.length === 0) return 'Nenhum quarto livre nesse período.';
        return `Livres: ${free.map((r) => `${r.name} (até ${r.capacity} pessoas), ${r.nights} diária(s), ${r.dailyRate > 0 ? `total ${brl(r.total)}` : 'valor a combinar'}`).join('; ')}.`;
      }
      case 'criar_reserva': {
        const bad = checkDates(a.entrada);
        if (bad) return bad;
        const room = roomByName(a.quarto);
        if (!room) return `Quarto não encontrado. Opções: ${rooms.map((r) => r.name).join(', ')}.`;
        if (Number(a.pessoas ?? 1) > room.capacity) return `${room.name} acomoda até ${room.capacity} pessoas.`;
        if ((await mine()).length >= MAX_OPEN_BOOKINGS) return 'Este cliente já tem muitas reservas abertas: peça para falar com o responsável.';
        const b = await createBooking(tenantId, { ...fields(a), roomId: room.id, guestPhone: conversation.contactPhone ?? '' },
          { actor: 'AI', contactId: conversation.contactId, conversationId: conversation.id });
        return `Reserva criada. ${describe(b)}`;
      }
      case 'alterar_reserva': {
        const b = await ownBooking(a.numero);
        if (!b) return 'Reserva não encontrada para este cliente.';
        if (a.entrada != null && a.entrada !== b.checkInDate) {
          const bad = checkDates(a.entrada);
          if (bad) return bad;
        }
        let room = rooms.find((r) => r.id === b.room?.id) ?? null;
        const patch = fields(a);
        if (a.quarto) {
          room = roomByName(a.quarto);
          if (!room) return `Quarto não encontrado. Opções: ${rooms.map((r) => r.name).join(', ')}.`;
          patch.roomId = room.id;
        }
        if (room && Number(a.pessoas ?? b.guestsCount) > room.capacity) return `${room.name} acomoda até ${room.capacity} pessoas.`;
        return `Reserva alterada. ${describe(await updateBooking(tenantId, b.id, patch, 'AI'))}`;
      }
      case 'cancelar_reserva': {
        const b = await ownBooking(a.numero);
        if (!b) return 'Reserva não encontrada para este cliente.';
        await cancelBooking(tenantId, b.id, 'AI');
        return `Reserva ${b.number} cancelada.`;
      }
      case 'passar_contato':
        if (!contact) return 'Contato não cadastrado: diga que o responsável vai responder por aqui.';
        pendingContact = contact;
        return 'O contato será enviado logo depois da sua resposta.';
      case 'enviar_arquivos': {
        const wanted = (Array.isArray(a.numeros) ? a.numeros : []).map((n) => listed[Number(n) - 1]).filter(Boolean);
        for (const m of wanted) {
          if (pendingMedia.length >= MAX_MEDIA_PER_ANSWER) break;
          if (!pendingMedia.some((p) => p.id === m.id)) pendingMedia.push(m);
        }
        return pendingMedia.length ? `Serão enviados junto com a sua resposta: ${pendingMedia.map((m) => m.title).join(', ')}.` : 'Nenhum arquivo com esses números.';
      }
      default:
        return 'Ferramenta desconhecida.';
    }
  }

  return {
    instructions: lines.join('\n'),
    tools,
    pendingMedia,
    get pendingContact() { return pendingContact; },
    execute: async (name, args) => {
      try {
        return await run(name, args);
      } catch (err) {
        if (err instanceof ZodError) return `Não deu certo: ${err.issues.map((x) => x.message).join('; ')}`;
        if (err instanceof AppError) return `Não deu certo: ${err.message}`;
        console.error(`[Reservas] ferramenta ${name} falhou:`, (err as Error)?.message);
        return 'Não deu certo por um problema no sistema. Diga que o responsável vai confirmar.';
      }
    },
  };
}
