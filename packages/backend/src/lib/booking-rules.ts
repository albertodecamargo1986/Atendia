/**
 * Regras puras das reservas (sem banco): datas, valores e conferência do comprovante Pix.
 * Tudo que decide "está pago" fica aqui, em código — nunca na opinião da IA.
 */
import { DEFAULT_TIMEZONE } from './wa-pacing.js';

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const MAX_NIGHTS = 60;

const DAY_MS = 86_400_000;

/** "2026-12-24" → Date (meia-noite UTC) ou null se a data não existir (ex.: 31/02). */
export function parseDay(value: unknown): Date | null {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return null;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? d : null;
}

export const dayString = (d: Date): string => d.toISOString().slice(0, 10);
export const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * DAY_MS);
export const nightsBetween = (checkIn: Date, checkOut: Date): number =>
  Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS);

/** Hoje no fuso da pousada (e não no fuso do servidor). */
export function todayString(now: Date = new Date(), timeZone = DEFAULT_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export const toCents = (v: unknown): number => Math.round(Number(v ?? 0) * 100);
export const fromCents = (c: number): number => Math.round(c) / 100;

export function brl(v: unknown): string {
  return `R$ ${Number(v ?? 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

export function brDay(d: Date | string): string {
  const [y, m, day] = (typeof d === 'string' ? d : dayString(d)).split('-');
  return `${day}/${m}/${y}`;
}

export type PaymentStatus = 'PENDING' | 'PARTIAL' | 'PAID';
export function paymentStatusFor(totalCents: number, paidCents: number): PaymentStatus {
  if (paidCents <= 0) return 'PENDING';
  return paidCents >= totalCents ? 'PAID' : 'PARTIAL';
}

// ─── Pix ─────────────────────────────────────────────────────────────────────

const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Tira pontuação, deixa os caracteres escondidos (*, •, x) como "?". Celular perde o 55. */
function keyPattern(raw: string): string {
  const cleaned = plain(raw).replace(/[*•●·x#]/g, '?').replace(/[^0-9?]/g, '');
  return cleaned.length > 11 && cleaned.startsWith('55') && cleaned.length <= 13 ? cleaned.slice(2) : cleaned;
}

/**
 * A chave impressa no comprovante é a da pousada? Aceita partes escondidas pelo banco
 * ("(19) •••••-6593"), desde que pelo menos 4 dígitos apareçam e nenhum seja diferente.
 */
export function pixKeyMatches(printed: string, configured: string): boolean {
  if (!printed.trim() || !configured.trim()) return false;
  // E-mail ou chave aleatória: precisa ser idêntica
  if (/[a-z]/i.test(configured)) return plain(printed) === plain(configured);
  const a = keyPattern(printed);
  const b = keyPattern(configured);
  if (a.length !== b.length || b.length < 8) return false;
  let visible = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '?') continue;
    if (a[i] !== b[i]) return false;
    visible++;
  }
  return visible >= 4;
}

/** Nome do recebedor: primeiro nome igual e pelo menos mais um sobrenome em comum. */
export function holderNameMatches(printed: string, configured: string): boolean {
  const words = (s: string) => plain(s).split(/[^a-z]+/).filter((w) => w.length > 2);
  const a = words(printed);
  const b = words(configured);
  if (a.length < 2 || b.length < 2 || a[0] !== b[0]) return false;
  return a.slice(1).some((w) => b.slice(1).includes(w));
}

export interface ReceiptReading {
  isReceipt: boolean;
  /** "Pix agendado", "em processamento", "falhou" → false */
  completed: boolean;
  amount: number | null;
  recipientKey: string;
  recipientName: string;
  payerName: string;
  /** AAAA-MM-DD */
  paidAt: string;
  transactionId: string;
}

export interface ReceiptCheckInput {
  reading: ReceiptReading;
  pixKey: string;
  pixHolderName: string;
  /** quanto falta pagar da reserva (centavos) */
  remainingCents: number;
  bookingCreatedDay: string;
  today: string;
  alreadyUsed: boolean;
}

/** Confere o comprovante. Só devolve ok quando TODAS as condições batem. */
export function checkReceipt(i: ReceiptCheckInput): { ok: boolean; reason: string } {
  const r = i.reading;
  const cents = r.amount == null ? 0 : toCents(r.amount);
  // Valor diferente do que falta entra sempre no motivo, junto com o outro problema
  const amountNote = cents > 0 && i.remainingCents > 0 && cents !== i.remainingCents
    ? ` O comprovante é de ${brl(fromCents(cents))} e faltam ${brl(fromCents(i.remainingCents))}.` : '';
  const no = (reason: string) => ({ ok: false, reason: reason + amountNote });
  if (i.alreadyUsed) return no('Este comprovante já foi enviado antes.');
  if (!r.completed) return no('O Pix parece agendado ou não concluído.');
  if (cents <= 0) return no('Não consegui ler o valor.');
  if (!i.pixKey && !i.pixHolderName) return no(STAFF_ONLY_REASONS.noPixKey);

  const keyShown = !!r.recipientKey.trim();
  const keyOk = keyShown && pixKeyMatches(r.recipientKey, i.pixKey);
  const nameOk = holderNameMatches(r.recipientName, i.pixHolderName);
  // Chave visível e diferente derruba, mesmo que o nome seja parecido
  if (keyShown && !keyOk) return no('A chave Pix do comprovante não é a da pousada.');
  if (!keyOk && !nameOk) return no('Não deu para confirmar quem recebeu o Pix.');

  const day = parseDay(r.paidAt);
  if (!day) return no('Não consegui ler a data do pagamento.');
  if (r.paidAt < dayString(addDays(parseDay(i.bookingCreatedDay)!, -1))) return no('O Pix é mais antigo que a reserva.');
  if (r.paidAt > i.today) return no('A data do Pix está no futuro.');
  if (r.transactionId.replace(/[^a-z0-9]/gi, '').length < 8) return no('Não consegui ler o código da transação.');
  if (i.remainingCents <= 0) return no('A reserva já estava paga.');
  if (cents > i.remainingCents) return no('O valor é maior do que o que falta pagar.');
  return { ok: true, reason: '' };
}

/** Motivos que só interessam à equipe: nunca vão para o cliente. */
export const STAFF_ONLY_REASONS = {
  noPixKey: 'A chave Pix da pousada não está cadastrada.',
  noBooking: 'Não achei a reserva deste cliente.',
  manyBookings: 'O cliente tem mais de uma reserva em aberto. Confira de qual é.',
  unpaid: 'Pagamento desmarcado no painel. Confira de novo.',
  attached: 'Anexado pelo painel. Confira o valor.',
} as const;

/** O que pode ser dito ao cliente sobre o problema do comprovante ('' = nada). */
export function customerReason(reason: string): string {
  let out = reason;
  for (const r of Object.values(STAFF_ONLY_REASONS)) out = out.replace(r, '');
  return out.trim();
}

/** Mensagem que o robô manda quando a equipe recusa o comprovante. */
export function rejectionMessage(i: { guestName?: string; bookingNumber?: number; reason: string }): string {
  const first = i.guestName?.trim().split(/\s+/)[0];
  return `${first ? `Oi, ${first}!` : 'Oi!'} O comprovante que você enviou${i.bookingNumber ? ` para a reserva nº ${i.bookingNumber}` : ''} não pôde ser aceito.\n\n`
    + `Motivo: ${i.reason.trim()}\n\nPode conferir e me mandar o comprovante certo por aqui? Se tiver alguma dúvida, é só escrever.`;
}

/**
 * Primeira noite sem vaga no período (null = há vaga em todas). `stays` são as reservas ativas,
 * inclusive as que ainda não têm quarto definido: elas também ocupam uma vaga.
 */
export function firstFullNight(stays: { checkInDate: Date; checkOutDate: Date }[], from: Date, to: Date, rooms: number): Date | null {
  for (let d = from; d < to; d = addDays(d, 1)) {
    if (stays.filter((s) => s.checkInDate <= d && s.checkOutDate > d).length >= rooms) return d;
  }
  return null;
}

/** Celular com DDD (com ou sem 55) → só dígitos com 55; '' se não for um telefone do Brasil. */
export function brPhoneDigits(phone: string): string {
  const d = phone.replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10 || d.length === 11) return `55${d}`;
  return /^55\d{10,11}$/.test(d) ? d : '';
}

/** Mensagem com o contato de quem atende em pessoa ('' se o telefone não estiver cadastrado). */
export function contactMessage(name: string, phone: string): string {
  const d = brPhoneDigits(phone);
  if (!d) return '';
  const shown = `(${d.slice(2, 4)}) ${d.slice(4, -4)}-${d.slice(-4)}`;
  return `Fale direto com ${name.trim() || 'o responsável'} pelo WhatsApp ${shown}.\nToque aqui para abrir a conversa: https://wa.me/${d}`;
}
