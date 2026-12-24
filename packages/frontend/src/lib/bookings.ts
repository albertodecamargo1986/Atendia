import api from '../services/api';

export interface Receipt {
  id: string; bookingId: string | null; mediaUrl: string; mediaType: string; amount: number | null;
  recipientName: string; payerName: string; paidAt: string;
  status: 'AUTO_OK' | 'APPROVED' | 'REVIEW' | 'REJECTED'; reason: string; createdAt: string;
  /** Motivo sugerido para o cliente; dá para avisar pela conversa do WhatsApp? */
  customerReason: string; canNotify: boolean;
}
export interface Booking {
  id: string; number: number; room: { id: string; name: string } | null; ticketId?: string | null;
  guestName: string; guestPhone: string; guestsCount: number;
  checkInDate: string; checkInTime: string; checkOutDate: string; checkOutTime: string; nights: number;
  dailyRate: number; totalAmount: number; amountPaid: number;
  status: 'ACTIVE' | 'CANCELLED'; paymentStatus: 'PENDING' | 'PARTIAL' | 'PAID'; paymentCheckedBy: 'AI' | 'HUMAN' | null;
  notes: string; createdBy: 'AI' | 'HUMAN'; receipts: Receipt[];
}
export interface BookingList { today: string; bookings: Booking[]; looseReceipts: Receipt[]; total: number; received: number }
export interface Room { id: string; name: string; description: string; dailyRate: number; capacity: number }
export interface RoomOption extends Room { available: boolean }
export interface Settings { name: string; pixKey: string; pixHolderName: string; contactName: string; contactPhone: string; defaultCheckIn: string; defaultCheckOut: string; botEnabled: boolean }
export interface BotMedia { id: string; title: string; description: string; mediaUrl: string; mediaType: 'IMAGE' | 'VIDEO'; roomId: string | null; room: { id: string; name: string } | null }
export interface GoogleStatus {
  appReady: boolean; addressReady: boolean; redirectUri: string; connected: boolean; email: string | null;
  lastSyncAt: string | null; error: string | null; spreadsheetUrl: string | null; calendarUrl: string | null;
}

export const get = <T,>(path: string, params?: object) => api.get<T>(`/bookings${path}`, { params }).then((r) => r.data);
export const post = <T,>(path: string, body?: unknown) => api.post<T>(`/bookings${path}`, body).then((r) => r.data);
export const patch = <T,>(path: string, body?: unknown) => api.patch<T>(`/bookings${path}`, body).then((r) => r.data);
export const put = <T,>(path: string, body?: unknown) => api.put<T>(`/bookings${path}`, body).then((r) => r.data);
export const del = <T,>(path: string) => api.delete<T>(`/bookings${path}`).then((r) => r.data);
export function upload<T>(path: string, fields: Record<string, string | File>) {
  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => form.append(k, v));
  return api.post<T>(`/bookings${path}`, form, { headers: { 'Content-Type': 'multipart/form-data' } }).then((r) => r.data);
}

export const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const utc = (day: string) => new Date(`${day}T00:00:00Z`);
export const addDays = (day: string, n: number) => new Date(utc(day).getTime() + n * 86_400_000).toISOString().slice(0, 10);
export const nights = (from: string, to: string) => Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000);
export const weekday = (day: string) => new Intl.DateTimeFormat('pt-BR', { weekday: 'long', timeZone: 'UTC' }).format(utc(day)).replace('-feira', '');
/** "24 de dezembro" */
export const longDay = (day: string) => new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(utc(day));
export const shortDay = (day: string) => day.split('-').reverse().slice(0, 2).join('/');
export const monthName = (month: string) => {
  const t = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utc(`${month}-01`));
  return t[0].toUpperCase() + t.slice(1);
};
export const shiftMonth = (month: string, n: number) => {
  const d = utc(`${month}-01`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};

/** Aceita "150", "150,50" e "1.250,00". */
export function parseMoney(text: string): number {
  const t = text.replace(/[^\d.,]/g, '');
  const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t);
  return Number.isFinite(n) ? n : 0;
}
export const moneyText = (v: number) => (v ? v.toFixed(2).replace('.', ',') : '');
