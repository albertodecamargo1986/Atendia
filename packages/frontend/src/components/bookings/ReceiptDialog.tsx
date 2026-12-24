import { useRef, useState } from 'react';
import { FileText, Paperclip } from 'lucide-react';
import { toast } from 'sonner';
import { getErrorMessage } from '../../lib/errors';
import { brl, moneyText, parseMoney, post, shortDay, upload, type Booking, type Receipt } from '../../lib/bookings';
import { mediaSrc } from '../chat/ChatParts';
import { BigButton, BigDialog, BigInput } from './Big';

const LABEL: Record<Receipt['status'], string> = {
  AUTO_OK: 'Conferido pelo robô', APPROVED: 'Conferido por você', REVIEW: 'Falta conferir', REJECTED: 'Não vale',
};

function ReceiptItem({ r, bookings, onSaved }: { r: Receipt; bookings?: Booking[]; onSaved: () => void }) {
  const [amount, setAmount] = useState(moneyText(r.amount ?? 0));
  const [bookingId, setBookingId] = useState('');
  const [busy, setBusy] = useState(false);
  const src = mediaSrc(r.mediaUrl);

  async function review(accept: boolean) {
    setBusy(true);
    try {
      await post(`/receipts/${r.id}/review`, { accept, ...(accept ? { amount: parseMoney(amount) } : {}), ...(bookingId ? { bookingId } : {}) });
      toast.success(accept ? 'Pagamento anotado' : 'Comprovante recusado');
      onSaved();
    } catch (err) { toast.error(getErrorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <section className="rounded-2xl border-[3px] border-black p-4 flex flex-col gap-4">
      <p className="text-2xl font-extrabold">{LABEL[r.status]}</p>
      {r.reason && <p className="text-xl rounded-xl border-2 border-black bg-[#ffe199] px-4 py-3">{r.reason}</p>}
      {r.mediaType === 'IMAGE'
        ? <a href={src} target="_blank" rel="noreferrer"><img src={src} alt="Comprovante enviado" className="w-full max-h-[70vh] object-contain border-2 border-black rounded-xl bg-neutral-100" /></a>
        : <a href={src} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 text-xl font-bold underline min-h-[56px]"><FileText size={28} aria-hidden /> Abrir o comprovante (PDF)</a>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-lg">
        {r.amount != null && <><dt>Valor lido</dt><dd className="font-bold">{brl(r.amount)}</dd></>}
        {r.paidAt && <><dt>Data</dt><dd className="font-bold">{/^\d{4}-/.test(r.paidAt) ? shortDay(r.paidAt) : r.paidAt}</dd></>}
        {r.payerName && <><dt>Quem pagou</dt><dd className="font-bold">{r.payerName}</dd></>}
        {r.recipientName && <><dt>Quem recebeu</dt><dd className="font-bold">{r.recipientName}</dd></>}
      </dl>
      {r.status === 'REVIEW' && (
        <>
          <p className="text-lg">Antes de aceitar, veja no banco se o dinheiro caiu.</p>
          {bookings && (
            <label className="text-lg font-bold">De quem é este comprovante?
              <select value={bookingId} onChange={(e) => setBookingId(e.target.value)} className="block mt-1.5 w-full min-h-[56px] px-3 rounded-xl border-2 border-black text-xl">
                <option value="">Escolha a reserva</option>
                {bookings.map((b) => <option key={b.id} value={b.id}>{b.guestName}, {b.room?.name ?? 'sem quarto'}, {shortDay(b.checkInDate)}</option>)}
              </select>
            </label>
          )}
          <BigInput label="Valor que foi pago (R$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <div className="grid sm:grid-cols-2 gap-3">
            <BigButton tone="ok" disabled={busy || parseMoney(amount) <= 0 || (!!bookings && !bookingId)} onClick={() => review(true)}>Está certo</BigButton>
            <BigButton tone="danger" disabled={busy} onClick={() => review(false)}>Não vale</BigButton>
          </div>
        </>
      )}
    </section>
  );
}

/** `booking`: comprovantes de uma reserva. Sem ela: comprovantes que o robô não soube de quem são. */
export default function ReceiptDialog({ booking, loose, bookings, onClose, onSaved }: {
  booking?: Booking; loose?: Receipt[]; bookings: Booking[]; onClose: () => void; onSaved: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const list = booking?.receipts ?? loose ?? [];

  async function attach(file?: File) {
    if (!file || !booking) return;
    setBusy(true);
    try { await upload(`/${booking.id}/receipts`, { file }); toast.success('Comprovante anexado'); onSaved(); } catch (err) { toast.error(getErrorMessage(err)); } finally { setBusy(false); }
  }
  async function unpay() {
    try { await post(`/${booking!.id}/paid`, { paid: false }); onSaved(); } catch (err) { toast.error(getErrorMessage(err)); }
  }

  return (
    <BigDialog title={booking ? `Comprovantes de ${booking.guestName}` : 'De quem são estes comprovantes?'} onClose={onClose}>
      <div className="flex flex-col gap-5">
        {booking && <p className="text-xl">Total {brl(booking.totalAmount)}. Já pagou <strong>{brl(booking.amountPaid)}</strong>.</p>}
        {list.length === 0 && <p className="text-xl">Nenhum comprovante ainda. Quando o cliente mandar pelo WhatsApp, ele aparece aqui.</p>}
        {list.map((r) => <ReceiptItem key={`${r.id}-${r.status}`} r={r} bookings={booking ? undefined : bookings} onSaved={onSaved} />)}
        {booking && (
          <>
            <input ref={input} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" className="hidden" onChange={(e) => { void attach(e.target.files?.[0]); e.target.value = ''; }} />
            <BigButton disabled={busy} onClick={() => input.current?.click()}><Paperclip size={24} aria-hidden /> {busy ? 'Enviando...' : 'Anexar comprovante'}</BigButton>
            {booking.amountPaid > 0 && <BigButton tone="danger" onClick={unpay}>Desmarcar pagamento</BigButton>}
          </>
        )}
      </div>
    </BigDialog>
  );
}
