import { AlertTriangle, Bot, CheckCircle2, LogIn, LogOut, MessageCircle, Paperclip, Pencil, Phone, Trash2, Users, XCircle } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { brl, longDay, weekday, type Booking } from '../../lib/bookings';
import { BigButton } from './Big';

export const needsReview = (b: Booking) => b.receipts.some((r) => r.status === 'REVIEW');

function Payment({ b }: { b: Booking }) {
  const missing = b.totalAmount - b.amountPaid;
  const review = needsReview(b);
  const view = b.paymentStatus === 'PAID'
    ? { cls: 'bg-[#d6f5df] border-[#0b6b2e]', Icon: CheckCircle2, title: 'PAGO', text: b.paymentCheckedBy === 'AI' ? 'O robô conferiu o comprovante. Veja se o dinheiro caiu na conta.' : '' }
    : review
      ? { cls: 'bg-[#ffe199] border-black', Icon: AlertTriangle, title: 'CONFERIR COMPROVANTE', text: b.receipts.find((r) => r.status === 'REVIEW')?.reason ?? '' }
      : b.paymentStatus === 'PARTIAL'
        ? { cls: 'bg-[#ffe199] border-black', Icon: AlertTriangle, title: `FALTAM ${brl(missing)}`, text: `Já pagou ${brl(b.amountPaid)}` }
        : { cls: 'bg-[#ffe0e0] border-[#a30f0f]', Icon: XCircle, title: 'NÃO PAGOU', text: '' };
  return (
    <div className={`flex items-center gap-3 rounded-xl border-2 px-4 py-3 ${view.cls}`}>
      <view.Icon size={34} className="shrink-0" aria-hidden />
      <div className="min-w-0">
        <p className="text-xl sm:text-2xl font-extrabold">{view.title}</p>
        {view.text && <p className="text-lg">{view.text}</p>}
      </div>
    </div>
  );
}

function Day({ kind, day, time, today }: { kind: 'in' | 'out'; day: string; time: string; today: string }) {
  const Icon = kind === 'in' ? LogIn : LogOut;
  return (
    <div className="p-4">
      <p className="flex items-center gap-2 text-lg font-bold"><Icon size={22} aria-hidden /> {kind === 'in' ? 'Entrada' : 'Saída'}</p>
      <p className="text-2xl font-extrabold leading-tight mt-1">{day === today ? 'HOJE' : longDay(day)}</p>
      <p className="text-lg">{day === today ? longDay(day) : weekday(day)}, às <strong>{time}</strong></p>
    </div>
  );
}

export default function BookingCard({ b, today, onEdit, onPay, onReceipts, onRestore, onDelete }: {
  b: Booking; today: string; onEdit: () => void; onPay: () => void; onReceipts: () => void; onRestore: () => void; onDelete: () => void;
}) {
  const navigate = useNavigate();
  const cancelled = b.status === 'CANCELLED';
  return (
    <article className="rounded-2xl border-[3px] border-black bg-white overflow-hidden flex flex-col" aria-label={`Reserva de ${b.guestName}`}>
      <div className="bg-[#fff0cc] border-b-[3px] border-black px-4 py-3 flex items-center justify-between gap-3">
        <p className="text-2xl sm:text-3xl font-extrabold">{b.room?.name ?? 'SEM QUARTO'}</p>
        <p className="flex items-center gap-1.5 text-lg font-semibold shrink-0">
          {b.createdBy === 'AI' && <><Bot size={22} aria-hidden /> Robô, </>}nº {b.number}
        </p>
      </div>

      <div className="px-4 pt-4">
        <h3 className="text-2xl sm:text-3xl font-extrabold leading-tight break-words">{b.guestName}</h3>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-lg mt-1">
          {b.guestPhone && <a href={`tel:${b.guestPhone.replace(/[^\d+]/g, '')}`} className="inline-flex items-center gap-1.5 underline min-h-[44px]"><Phone size={20} aria-hidden /> {formatPhone(b.guestPhone)}</a>}
          <span className="inline-flex items-center gap-1.5 min-h-[44px]"><Users size={20} aria-hidden /> {b.guestsCount} {b.guestsCount === 1 ? 'pessoa' : 'pessoas'}</span>
        </div>
      </div>

      <div className="grid grid-cols-1 min-[480px]:grid-cols-2 m-4 rounded-xl border-2 border-black divide-y-2 min-[480px]:divide-y-0 min-[480px]:divide-x-2 divide-black">
        <Day kind="in" day={b.checkInDate} time={b.checkInTime} today={today} />
        <Day kind="out" day={b.checkOutDate} time={b.checkOutTime} today={today} />
      </div>

      <div className="px-4 pb-4 flex flex-col gap-4 mt-auto">
        <p className="text-xl">
          {b.nights} {b.nights === 1 ? 'diária' : 'diárias'} de {brl(b.dailyRate)} = <strong className="text-2xl whitespace-nowrap">{brl(b.totalAmount)}</strong>
        </p>
        {b.notes && <p className="text-lg border-l-4 border-black pl-3 break-words">{b.notes}</p>}

        {cancelled ? (
          <>
            <p className="text-2xl font-extrabold">RESERVA CANCELADA</p>
            <BigButton onClick={onRestore}>Voltar a valer</BigButton>
            <BigButton tone="danger" onClick={onDelete}><Trash2 size={24} aria-hidden /> Apagar</BigButton>
          </>
        ) : (
          <>
            <Payment b={b} />
            <div className="grid grid-cols-1 min-[480px]:grid-cols-2 gap-3">
              {needsReview(b)
                ? <BigButton tone="ok" className="min-[480px]:col-span-2" onClick={onReceipts}><Paperclip size={24} aria-hidden /> Ver comprovante</BigButton>
                : b.paymentStatus !== 'PAID' || b.paymentCheckedBy === 'AI'
                  ? <BigButton tone="ok" className="min-[480px]:col-span-2" onClick={onPay}><CheckCircle2 size={24} aria-hidden /> {b.paymentStatus === 'PAID' ? 'O dinheiro caiu na conta' : 'Já pagou'}</BigButton>
                  : null}
              {!needsReview(b) && <BigButton onClick={onReceipts}><Paperclip size={24} aria-hidden /> Comprovante</BigButton>}
              <BigButton onClick={onEdit}><Pencil size={24} aria-hidden /> Mudar</BigButton>
              {b.ticketId && <BigButton onClick={() => navigate(`/tickets?ticket=${b.ticketId}`)}><MessageCircle size={24} aria-hidden /> Conversa</BigButton>}
              <BigButton tone="danger" onClick={onDelete}><Trash2 size={24} aria-hidden /> Apagar</BigButton>
            </div>
          </>
        )}
      </div>
    </article>
  );
}

function formatPhone(p: string) {
  const d = p.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  return d.length >= 10 ? `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}` : p;
}
