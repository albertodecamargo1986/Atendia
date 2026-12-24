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
  const no = (reason: string) => ({ ok: false, reason });
  const r = i.reading;
  if (i.alreadyUsed) return no('Este comprovante já foi enviado antes.');
  if (!r.completed) return no('O Pix parece agendado ou não concluído.');
  const cents = r.amount == null ? 0 : toCents(r.amount);
  if (cents <= 0) return no('Não consegui ler o valor.');
  if (!i.pixKey && !i.pixHolderName) return no('A chave Pix da pousada não está cadastrada.');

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
  if (cents > i.remainingCents) return no(`O valor (${brl(fromCents(cents))}) é maior que o que falta (${brl(fromCents(i.remainingCents))}).`);
  return { ok: true, reason: '' };
}
