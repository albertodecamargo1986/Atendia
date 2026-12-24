import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { getIO } from '../lib/socket.js';
import { queueGoogleSync } from '../workers/lodging-queue.js';
import {
  MAX_NIGHTS, STAFF_ONLY_REASONS, TIME_RE, addDays, brDay, brPhoneDigits, customerReason, dayString, firstFullNight, fromCents, nightsBetween, parseDay, paymentStatusFor,
  toCents, todayString,
} from '../lib/booking-rules.js';

export type Actor = 'AI' | 'HUMAN';
type Tx = Prisma.TransactionClient;

const day = z.string().refine((v) => !!parseDay(v), 'Data inválida');
const time = z.string().regex(TIME_RE, 'Horário inválido (use 14:00)');
const money = z.coerce.number().finite().min(0, 'Valor inválido').max(1_000_000, 'Valor muito alto');

export const bookingInputSchema = z.object({
  guestName: z.string().trim().min(2, 'Escreva o nome do hóspede').max(120),
  guestPhone: z.string().trim().max(30).optional(),
  guestsCount: z.coerce.number().int().min(1).max(50).optional(),
  roomId: z.string().uuid().nullable().optional(),
  checkInDate: day,
  checkInTime: time.optional(),
  checkOutDate: day,
  checkOutTime: time.optional(),
  dailyRate: money.optional(),
  notes: z.string().trim().max(1000).optional(),
});
export type BookingInput = z.infer<typeof bookingInputSchema>;

export const settingsSchema = z.object({
  name: z.string().trim().max(80).optional(),
  pixKey: z.string().trim().max(100).optional(),
  pixHolderName: z.string().trim().max(120).optional(),
  contactName: z.string().trim().max(60).optional(),
  contactPhone: z.string().trim().max(30).refine((v) => !v || !!brPhoneDigits(v), 'Escreva o celular do responsável com DDD').optional(),
  defaultCheckIn: time.optional(),
  defaultCheckOut: time.optional(),
  botEnabled: z.boolean().optional(),
});

export const roomSchema = z.object({
  name: z.string().trim().min(1, 'Escreva o nome ou número do quarto').max(60),
  description: z.string().trim().max(500).optional(),
  dailyRate: money,
  capacity: z.coerce.number().int().min(1).max(50),
});

export const mediaMetaSchema = z.object({
  title: z.string().trim().min(2, 'Escreva um nome para o arquivo').max(80),
  description: z.string().trim().max(300).optional(),
  roomId: z.string().uuid().nullable().optional(),
});

const notDeleted = { status: { not: 'DELETED' } } satisfies Prisma.BookingWhereInput;

const include = {
  room: { select: { id: true, name: true } },
  receipts: { where: { status: { not: 'NOT_RECEIPT' as const } }, orderBy: { createdAt: 'desc' as const } },
} satisfies Prisma.BookingInclude;
type BookingRow = Prisma.BookingGetPayload<{ include: typeof include }>;

export function serializeReceipt(r: Prisma.BookingReceiptGetPayload<object>) {
  return {
    id: r.id, bookingId: r.bookingId, mediaUrl: r.mediaUrl, mediaType: r.mediaType,
    amount: r.amount == null ? null : Number(r.amount), recipientName: r.recipientName, payerName: r.payerName,
    paidAt: r.paidAt, status: r.status, reason: r.reason, createdAt: r.createdAt,
    // Sugestão de motivo para o cliente e se dá para avisar pela conversa
    customerReason: customerReason(r.reason), canNotify: !!r.conversationId,
  };
}

export function serializeBooking(b: BookingRow) {
  return {
    id: b.id, number: b.number, room: b.room, conversationId: b.conversationId,
    guestName: b.guestName, guestPhone: b.guestPhone, guestsCount: b.guestsCount,
    checkInDate: dayString(b.checkInDate), checkInTime: b.checkInTime,
    checkOutDate: dayString(b.checkOutDate), checkOutTime: b.checkOutTime,
    nights: nightsBetween(b.checkInDate, b.checkOutDate),
    dailyRate: Number(b.dailyRate), totalAmount: Number(b.totalAmount), amountPaid: Number(b.amountPaid),
    status: b.status, paymentStatus: b.paymentStatus, paymentCheckedBy: b.paymentCheckedBy,
    notes: b.notes, createdBy: b.createdBy, updatedBy: b.updatedBy, createdAt: b.createdAt,
    receipts: b.receipts.map(serializeReceipt),
  };
}
export type BookingView = ReturnType<typeof serializeBooking>;

/** Avisa as telas abertas e agenda a atualização do Google. */
export function bookingChanged(tenantId: string, bookingId?: string) {
  try { getIO().to(`tenant:${tenantId}`).emit('booking:changed', { bookingId }); } catch { /* socket indisponível */ }
  void queueGoogleSync(tenantId);
}

/**
 * Uma alteração de reserva por vez em cada empresa: sem isso, o robô e uma pessoa (ou dois
 * clientes ao mesmo tempo) poderiam ocupar o mesmo quarto nas mesmas datas.
 */
export function withTenantLock<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'booking:' + tenantId}))`;
    return fn(tx);
  }, { maxWait: 10_000, timeout: 20_000 });
}

export async function getSettings(tenantId: string) {
  return prisma.lodgingSettings.upsert({ where: { tenantId }, create: { tenantId }, update: {} });
}

export async function updateSettings(tenantId: string, input: unknown) {
  const data = settingsSchema.parse(input);
  await prisma.lodgingSettings.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
  return getSettings(tenantId);
}

// ─── Quartos ─────────────────────────────────────────────────────────────────

const serializeRoom = (r: Prisma.RoomGetPayload<object>) => ({
  id: r.id, name: r.name, description: r.description, dailyRate: Number(r.dailyRate), capacity: r.capacity,
});

export async function listRooms(tenantId: string) {
  const rooms = await prisma.room.findMany({ where: { tenantId, isActive: true } });
  return rooms.map(serializeRoom).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { numeric: true }));
}

async function assertRoomNameFree(tenantId: string, name: string, exceptId?: string) {
  const same = await prisma.room.findFirst({
    where: { tenantId, isActive: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (same) throw new ConflictError(`Já existe um quarto chamado "${name}".`);
}

export async function createRoom(tenantId: string, input: unknown) {
  const data = roomSchema.parse(input);
  await assertRoomNameFree(tenantId, data.name);
  await getSettings(tenantId);
  const room = await prisma.room.create({ data: { tenantId, ...data } });
  bookingChanged(tenantId);
  return serializeRoom(room);
}

export async function updateRoom(tenantId: string, id: string, input: unknown) {
  const data = roomSchema.parse(input);
  const found = await prisma.room.findFirst({ where: { id, tenantId, isActive: true } });
  if (!found) throw new NotFoundError('Quarto', id);
  await assertRoomNameFree(tenantId, data.name, id);
  const room = await prisma.room.update({ where: { id }, data });
  if (room.name !== found.name) await prisma.booking.updateMany({ where: { tenantId, roomId: id }, data: { calendarDirty: true } });
  bookingChanged(tenantId);
  return serializeRoom(room);
}

export async function deleteRoom(tenantId: string, id: string) {
  await withTenantLock(tenantId, async (tx) => {
    const found = await tx.room.findFirst({ where: { id, tenantId, isActive: true } });
    if (!found) throw new NotFoundError('Quarto', id);
    const next = await tx.booking.count({
      where: { tenantId, roomId: id, status: 'ACTIVE', checkOutDate: { gte: parseDay(todayString())! } },
    });
    if (next > 0) throw new ConflictError(`Este quarto tem ${next} reserva(s) marcada(s). Mude as reservas de quarto antes.`);
    await tx.room.update({ where: { id }, data: { isActive: false } });
  });
  bookingChanged(tenantId);
}

// ─── Reservas ────────────────────────────────────────────────────────────────

async function findClash(tx: Tx, tenantId: string, roomId: string, from: Date, to: Date, exceptId?: string) {
  return tx.booking.findFirst({
    where: {
      tenantId, roomId, status: 'ACTIVE',
      checkInDate: { lt: to }, checkOutDate: { gt: from },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
  });
}

/** Troca de hóspedes no mesmo dia: um só pode entrar depois que o outro sair. */
async function assertTurnover(tx: Tx, tenantId: string, room: { id: string; name: string }, s: {
  from: Date; to: Date; inTime: string; outTime: string; exceptId?: string;
}) {
  const near = await tx.booking.findMany({
    where: {
      tenantId, roomId: room.id, status: 'ACTIVE', OR: [{ checkOutDate: s.from }, { checkInDate: s.to }],
      ...(s.exceptId ? { id: { not: s.exceptId } } : {}),
    },
  });
  for (const b of near) {
    if (+b.checkOutDate === +s.from && b.checkOutTime > s.inTime) {
      throw new ConflictError(`${room.name} só fica livre às ${b.checkOutTime} do dia ${brDay(s.from)}. Escolha uma entrada a partir desse horário.`);
    }
    if (+b.checkInDate === +s.to && b.checkInTime < s.outTime) {
      throw new ConflictError(`${room.name} tem outra entrada às ${b.checkInTime} do dia ${brDay(s.to)}. A saída precisa ser até esse horário.`);
    }
  }
}

const occupying = (tenantId: string, from: Date, to: Date, exceptId?: string) => ({
  tenantId, status: 'ACTIVE', checkInDate: { lt: to }, checkOutDate: { gt: from },
  OR: [{ roomId: null }, { room: { isActive: true } }],
  ...(exceptId ? { id: { not: exceptId } } : {}),
} satisfies Prisma.BookingWhereInput);

/** Nunca mais reservas do que quartos na mesma noite, contando as que estão sem quarto definido. */
async function assertVacancy(tx: Tx, tenantId: string, from: Date, to: Date, exceptId?: string) {
  const rooms = await tx.room.count({ where: { tenantId, isActive: true } });
  if (rooms === 0) return;
  const stays = await tx.booking.findMany({ where: occupying(tenantId, from, to, exceptId), select: { checkInDate: true, checkOutDate: true } });
  const full = firstFullNight(stays, from, to, rooms);
  if (full) throw new ConflictError(`Não há vaga na noite de ${brDay(full)}: todos os quartos já estão reservados, contando reservas sem quarto definido.`);
}

/** Quartos livres no período (a saída de um hóspede e a entrada de outro no mesmo dia não se chocam). */
export async function availableRooms(tenantId: string, checkIn: string, checkOut: string, exceptBookingId?: string) {
  const { from, to, nights } = validateStay(checkIn, checkOut);
  const rooms = await listRooms(tenantId);
  const busy = await prisma.booking.findMany({
    where: occupying(tenantId, from, to, exceptBookingId),
    select: { roomId: true, checkInDate: true, checkOutDate: true },
  });
  const taken = new Set(busy.map((b) => b.roomId));
  const full = !!firstFullNight(busy, from, to, rooms.length);
  return rooms.map((r) => ({ ...r, available: !full && !taken.has(r.id), nights, total: fromCents(toCents(r.dailyRate) * nights) }));
}

function validateStay(checkIn: string, checkOut: string) {
  const from = parseDay(checkIn);
  const to = parseDay(checkOut);
  if (!from || !to) throw new ValidationError('Data inválida');
  const nights = nightsBetween(from, to);
  if (nights < 1) throw new ValidationError('A saída precisa ser depois da entrada');
  if (nights > MAX_NIGHTS) throw new ValidationError(`Reserva muito longa (máximo de ${MAX_NIGHTS} diárias)`);
  return { from, to, nights };
}

export async function getBooking(tenantId: string, id: string): Promise<BookingView> {
  const b = await prisma.booking.findFirst({ where: { id, tenantId, ...notDeleted }, include });
  if (!b) throw new NotFoundError('Reserva', id);
  return serializeBooking(b);
}

export interface BookingOrigin { actor: Actor; contactId?: string | null; conversationId?: string | null }

export async function createBooking(tenantId: string, input: unknown, origin: BookingOrigin): Promise<BookingView> {
  const data = bookingInputSchema.parse(input);
  const { from, to, nights } = validateStay(data.checkInDate, data.checkOutDate);
  const settings = await getSettings(tenantId);

  const id = await withTenantLock(tenantId, async (tx) => {
    const room = data.roomId ? await tx.room.findFirst({ where: { id: data.roomId, tenantId, isActive: true } }) : null;
    if (data.roomId && !room) throw new NotFoundError('Quarto', data.roomId);
    if (room) {
      const clash = await findClash(tx, tenantId, room.id, from, to);
      if (clash) {
        // O robô repetiu o mesmo pedido (nova tentativa): devolve a reserva que já existe
        if (origin.actor === 'AI' && origin.conversationId && clash.conversationId === origin.conversationId
          && +clash.checkInDate === +from && +clash.checkOutDate === +to) return clash.id;
        throw clashError(room.name, clash, origin.actor);
      }
      await assertTurnover(tx, tenantId, room, {
        from, to, inTime: data.checkInTime ?? settings.defaultCheckIn, outTime: data.checkOutTime ?? settings.defaultCheckOut,
      });
    }
    await assertVacancy(tx, tenantId, from, to);
    const last = await tx.booking.aggregate({ where: { tenantId }, _max: { number: true } });
    const rateCents = toCents(data.dailyRate ?? room?.dailyRate ?? 0);
    const created = await tx.booking.create({
      data: {
        tenantId, number: (last._max.number ?? 0) + 1,
        roomId: room?.id ?? null, contactId: origin.contactId ?? null, conversationId: origin.conversationId ?? null,
        guestName: data.guestName, guestPhone: data.guestPhone ?? '', guestsCount: data.guestsCount ?? 1,
        checkInDate: from, checkInTime: data.checkInTime ?? settings.defaultCheckIn,
        checkOutDate: to, checkOutTime: data.checkOutTime ?? settings.defaultCheckOut,
        dailyRate: fromCents(rateCents), totalAmount: fromCents(rateCents * nights),
        notes: data.notes ?? '', createdBy: origin.actor, updatedBy: origin.actor,
      },
    });
    return created.id;
  });
  bookingChanged(tenantId, id);
  return getBooking(tenantId, id);
}

function clashError(roomName: string, clash: { guestName: string; checkInDate: Date; checkOutDate: Date }, actor: Actor) {
  // O robô nunca recebe o nome de outro hóspede
  return new ConflictError(actor === 'AI'
    ? `${roomName} já está ocupado nessas datas.`
    : `${roomName} já está reservado para ${clash.guestName}, de ${brDay(clash.checkInDate)} a ${brDay(clash.checkOutDate)}.`);
}

export async function updateBooking(tenantId: string, id: string, input: unknown, actor: Actor): Promise<BookingView> {
  const data = bookingInputSchema.partial().parse(input);
  await withTenantLock(tenantId, async (tx) => {
    const cur = await tx.booking.findFirst({ where: { id, tenantId, ...notDeleted } });
    if (!cur) throw new NotFoundError('Reserva', id);
    if (cur.status !== 'ACTIVE') throw new ValidationError('Esta reserva está cancelada');

    const { from, to, nights } = validateStay(
      data.checkInDate ?? dayString(cur.checkInDate), data.checkOutDate ?? dayString(cur.checkOutDate),
    );
    const roomId = data.roomId === undefined ? cur.roomId : data.roomId;
    const roomChanged = roomId !== cur.roomId;
    const room = roomId ? await tx.room.findFirst({ where: { id: roomId, tenantId, ...(roomChanged ? { isActive: true } : {}) } }) : null;
    if (roomId && !room) throw new NotFoundError('Quarto', roomId);
    if (room) {
      const clash = await findClash(tx, tenantId, room.id, from, to, id);
      if (clash) throw clashError(room.name, clash, actor);
    }
    const datesChanged = +from !== +cur.checkInDate || +to !== +cur.checkOutDate;
    const inTime = data.checkInTime ?? cur.checkInTime;
    const outTime = data.checkOutTime ?? cur.checkOutTime;
    // Só confere de novo se algo mudou: corrigir um nome não pode esbarrar em reserva antiga
    if (room && (roomChanged || datesChanged || inTime !== cur.checkInTime || outTime !== cur.checkOutTime)) {
      await assertTurnover(tx, tenantId, room, { from, to, inTime, outTime, exceptId: id });
    }
    if (roomChanged || datesChanged) await assertVacancy(tx, tenantId, from, to, id);
    const rateCents = data.dailyRate !== undefined ? toCents(data.dailyRate)
      : roomChanged && room ? toCents(room.dailyRate) : toCents(cur.dailyRate);
    await tx.booking.update({
      where: { id },
      data: {
        guestName: data.guestName, guestPhone: data.guestPhone, guestsCount: data.guestsCount, notes: data.notes,
        checkInTime: data.checkInTime, checkOutTime: data.checkOutTime,
        roomId, checkInDate: from, checkOutDate: to,
        dailyRate: fromCents(rateCents), totalAmount: fromCents(rateCents * nights),
        updatedBy: actor, calendarDirty: true,
      },
    });
    await recomputePayment(tx, id);
  });
  bookingChanged(tenantId, id);
  return getBooking(tenantId, id);
}

export async function cancelBooking(tenantId: string, id: string, actor: Actor): Promise<BookingView> {
  await withTenantLock(tenantId, async (tx) => {
    const cur = await tx.booking.findFirst({ where: { id, tenantId, ...notDeleted } });
    if (!cur) throw new NotFoundError('Reserva', id);
    if (actor === 'AI' && toCents(cur.amountPaid) > 0) {
      throw new ValidationError('Reserva com pagamento: só o responsável pela pousada pode cancelar.');
    }
    await tx.booking.update({ where: { id }, data: { status: 'CANCELLED', updatedBy: actor, calendarDirty: true } });
  });
  bookingChanged(tenantId, id);
  return getBooking(tenantId, id);
}

export async function restoreBooking(tenantId: string, id: string): Promise<BookingView> {
  await withTenantLock(tenantId, async (tx) => {
    const cur = await tx.booking.findFirst({ where: { id, tenantId, ...notDeleted }, include: { room: true } });
    if (!cur) throw new NotFoundError('Reserva', id);
    if (cur.roomId && cur.room) {
      const clash = await findClash(tx, tenantId, cur.roomId, cur.checkInDate, cur.checkOutDate, id);
      if (clash) throw clashError(cur.room.name, clash, 'HUMAN');
      await assertTurnover(tx, tenantId, cur.room, {
        from: cur.checkInDate, to: cur.checkOutDate, inTime: cur.checkInTime, outTime: cur.checkOutTime, exceptId: id,
      });
    }
    if (cur.status !== 'ACTIVE') await assertVacancy(tx, tenantId, cur.checkInDate, cur.checkOutDate, id);
    await tx.booking.update({ where: { id }, data: { status: 'ACTIVE', updatedBy: 'HUMAN', calendarDirty: true } });
  });
  bookingChanged(tenantId, id);
  return getBooking(tenantId, id);
}

/**
 * Apaga de vez. Com a Google Agenda ligada, a reserva fica marcada até o evento sair de lá
 * (a sincronização a remove do banco em seguida). Comprovantes já aceitos continuam guardados,
 * soltos, para o mesmo Pix não valer duas vezes.
 */
export async function deleteBooking(tenantId: string, id: string): Promise<void> {
  await withTenantLock(tenantId, async (tx) => {
    const cur = await tx.booking.findFirst({ where: { id, tenantId, ...notDeleted } });
    if (!cur) throw new NotFoundError('Reserva', id);
    await tx.bookingReceipt.updateMany({ where: { bookingId: id, status: 'REVIEW' }, data: { status: 'REJECTED' } });
    const google = await tx.lodgingSettings.findFirst({ where: { tenantId, googleRefreshEnc: { not: null } }, select: { id: true } });
    if (google) await tx.booking.update({ where: { id }, data: { status: 'DELETED', updatedBy: 'HUMAN', calendarDirty: true } });
    else await tx.booking.delete({ where: { id } });
  });
  bookingChanged(tenantId, id);
}

export type BookingListView = 'current' | 'month' | 'cancelled';

export async function listBookings(tenantId: string, opts: { view?: BookingListView; month?: string }) {
  const today = parseDay(todayString())!;
  let where: Prisma.BookingWhereInput = { tenantId, status: 'ACTIVE', checkOutDate: { gte: today } };
  if (opts.view === 'cancelled') where = { tenantId, status: 'CANCELLED', checkOutDate: { gte: addDays(today, -60) } };
  if (opts.view === 'month') {
    const start = parseDay(`${opts.month}-01`);
    if (!start) throw new ValidationError('Mês inválido');
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    where = { tenantId, status: 'ACTIVE', checkInDate: { gte: start, lt: end } };
  }
  const [rows, loose] = await Promise.all([
    prisma.booking.findMany({ where, include, orderBy: [{ checkInDate: 'asc' }, { checkInTime: 'asc' }, { number: 'asc' }], take: 500 }),
    prisma.bookingReceipt.findMany({ where: { tenantId, bookingId: null, status: 'REVIEW' }, orderBy: { createdAt: 'desc' }, take: 20 }),
  ]);
  const conversationIds = rows.flatMap((b) => b.conversationId ?? []);
  const tickets = conversationIds.length
    ? await prisma.ticket.findMany({ where: { tenantId, conversationId: { in: conversationIds } }, select: { id: true, conversationId: true } })
    : [];
  const ticketOf = new Map(tickets.map((t) => [t.conversationId, t.id]));
  // ticketId: abre o atendimento desta reserva no painel
  const bookings = rows.map((b) => ({ ...serializeBooking(b), ticketId: (b.conversationId && ticketOf.get(b.conversationId)) || null }));
  return {
    today: todayString(),
    bookings,
    looseReceipts: loose.map(serializeReceipt),
    total: fromCents(bookings.reduce((s, b) => s + toCents(b.totalAmount), 0)),
    received: fromCents(bookings.reduce((s, b) => s + toCents(b.amountPaid), 0)),
  };
}

// ─── Pagamento ───────────────────────────────────────────────────────────────

/** Recalcula quanto foi pago a partir dos comprovantes aceitos + o que a pessoa marcou à mão. */
export async function recomputePayment(tx: Tx, bookingId: string) {
  const b = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { receipts: { where: { status: { in: ['AUTO_OK', 'APPROVED'] } } } },
  });
  const paid = toCents(b.manualPaid) + b.receipts.reduce((s, r) => s + toCents(r.amount), 0);
  const checkedBy = paid <= 0 ? null : b.receipts.some((r) => r.status === 'AUTO_OK') ? 'AI' : 'HUMAN';
  await tx.booking.update({
    where: { id: bookingId },
    data: {
      amountPaid: fromCents(paid), paymentStatus: paymentStatusFor(toCents(b.totalAmount), paid),
      paymentCheckedBy: checkedBy, calendarDirty: true,
    },
  });
}

/** Pessoa marca/desmarca a reserva como paga. */
export async function setPaid(tenantId: string, id: string, paid: boolean): Promise<BookingView> {
  await withTenantLock(tenantId, async (tx) => {
    const b = await tx.booking.findFirst({ where: { id, tenantId, ...notDeleted } });
    if (!b) throw new NotFoundError('Reserva', id);
    if (paid && toCents(b.totalAmount) <= 0) throw new ValidationError('Escreva o valor da diária antes de marcar como pago');
    if (paid) {
      // Confirmação humana: o que o robô aceitou passa a contar como conferido por pessoa
      await tx.bookingReceipt.updateMany({ where: { bookingId: id, status: 'AUTO_OK' }, data: { status: 'APPROVED', reason: '' } });
      const missing = toCents(b.totalAmount) - toCents(b.amountPaid);
      if (missing > 0) await tx.booking.update({ where: { id }, data: { manualPaid: fromCents(toCents(b.manualPaid) + missing) } });
    } else {
      await tx.booking.update({ where: { id }, data: { manualPaid: 0 } });
      await tx.bookingReceipt.updateMany({
        where: { bookingId: id, status: { in: ['AUTO_OK', 'APPROVED'] } },
        data: { status: 'REVIEW', reason: STAFF_ONLY_REASONS.unpaid },
      });
    }
    await recomputePayment(tx, id);
  });
  bookingChanged(tenantId, id);
  return getBooking(tenantId, id);
}

/** Pessoa aceita ou recusa um comprovante (o valor pode ser corrigido e a reserva, escolhida). */
export async function reviewReceipt(tenantId: string, receiptId: string, input: unknown) {
  const data = z.object({
    accept: z.boolean(), amount: money.optional(), bookingId: z.string().uuid().optional(), reason: z.string().trim().max(300).optional(),
  }).parse(input);
  const { target: bookingId, receipt } = await withTenantLock(tenantId, async (tx) => {
    const r = await tx.bookingReceipt.findFirst({ where: { id: receiptId, tenantId } });
    if (!r) throw new NotFoundError('Comprovante', receiptId);
    const target = data.bookingId ?? r.bookingId;
    if (target && !(await tx.booking.findFirst({ where: { id: target, tenantId, ...notDeleted } }))) throw new NotFoundError('Reserva', target);
    const amount = data.amount ?? (r.amount == null ? 0 : Number(r.amount));
    if (data.accept && !target) throw new ValidationError('Escolha de qual reserva é este comprovante');
    if (data.accept && toCents(amount) <= 0) throw new ValidationError('Escreva o valor que foi pago');
    await tx.bookingReceipt.update({
      where: { id: receiptId },
      data: { status: data.accept ? 'APPROVED' : 'REJECTED', reason: data.accept ? '' : data.reason || customerReason(r.reason), bookingId: target, ...(data.accept ? { amount } : {}) },
    });
    // Já estava marcada como paga à mão: o comprovante substitui essa parte (não soma duas vezes)
    if (data.accept && target && r.status !== 'APPROVED' && r.status !== 'AUTO_OK') {
      const b = await tx.booking.findUniqueOrThrow({ where: { id: target } });
      const manual = Math.max(0, toCents(b.manualPaid) - toCents(amount));
      if (manual !== toCents(b.manualPaid)) await tx.booking.update({ where: { id: target }, data: { manualPaid: fromCents(manual) } });
    }
    if (r.bookingId && r.bookingId !== target) await recomputePayment(tx, r.bookingId);
    if (target) await recomputePayment(tx, target);
    return { target, receipt: r };
  });
  bookingChanged(tenantId, bookingId ?? undefined);
  return {
    booking: bookingId ? await getBooking(tenantId, bookingId) : null,
    receipt: { conversationId: receipt.conversationId }, wasRejected: receipt.status === 'REJECTED',
  };
}

// ─── Fotos e vídeos do robô ──────────────────────────────────────────────────

const mediaInclude = { room: { select: { id: true, name: true } } } satisfies Prisma.BotMediaInclude;

export async function listMedia(tenantId: string) {
  return prisma.botMedia.findMany({ where: { tenantId, isActive: true }, include: mediaInclude, orderBy: { createdAt: 'desc' } });
}

async function assertRoom(tenantId: string, roomId?: string | null) {
  if (roomId && !(await prisma.room.findFirst({ where: { id: roomId, tenantId, isActive: true } }))) throw new NotFoundError('Quarto', roomId);
}

export async function createMedia(tenantId: string, meta: unknown, file: { mediaUrl: string; mediaType: 'IMAGE' | 'VIDEO'; mimetype: string; size: number }) {
  const data = mediaMetaSchema.parse(meta);
  await assertRoom(tenantId, data.roomId);
  await getSettings(tenantId);
  return prisma.botMedia.create({ data: { tenantId, ...data, ...file }, include: mediaInclude });
}

export async function updateMedia(tenantId: string, id: string, meta: unknown) {
  const data = mediaMetaSchema.parse(meta);
  await assertRoom(tenantId, data.roomId);
  if (!(await prisma.botMedia.findFirst({ where: { id, tenantId, isActive: true } }))) throw new NotFoundError('Arquivo', id);
  return prisma.botMedia.update({ where: { id }, data, include: mediaInclude });
}

/** Só some da lista: conversas antigas ainda mostram o arquivo que já foi enviado. */
export async function deleteMedia(tenantId: string, id: string) {
  const r = await prisma.botMedia.updateMany({ where: { id, tenantId }, data: { isActive: false } });
  if (r.count === 0) throw new NotFoundError('Arquivo', id);
}
