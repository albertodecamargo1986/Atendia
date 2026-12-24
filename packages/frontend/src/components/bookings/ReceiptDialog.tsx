import { useRef, useState } from 'react';
import { FileText, Paperclip } from 'lucide-react';
import { toast } from 'sonner';
import { getErrorMessage } from '../../lib/errors';
import { brl, moneyText, parseMoney, post, shortDay, upload, type Booking, type Receipt } from '../../lib/bookings';
import { mediaSrc } from '../chat/ChatParts';
import { BigArea, BigButton, BigDialog, BigInput } from './Big';

const LABEL: Record<Receipt['status'], string> = {
  AUTO_OK: 'Conferido pelo robô', APPROVED: 'Conferido por você', REVIEW: 'Falta conferir', REJECTED: 'Não vale',
};

const REASONS = ['O Pix não caiu na conta.', 'O Pix foi para outra conta.', 'O Pix está agendado e ainda não foi pago.', 'A imagem não dá para ler.'];

function ReceiptItem({ r, missing, bookings, onSaved }: { r: Receipt; missing: number; bookings?: Booking[]; onSaved: () => void }) {
  const [amount, setAmount] = useState(moneyText(r.amount ?? 0));
  const [bookingId, setBookingId] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusing, setRefusing] = useState(false);
  const [reason, setReason] = useState(r.customerReason);
  const [notify, setNotify] = useState(r.canNotify);
  const src = mediaSrc(r.mediaUrl);

  async function review(accept: boolean) {
    setBusy(true);
    try {
      const { notified } = await post<{ notified: boolean }>(`/receipts/${r.id}/review`, {
        accept, ...(accept ? { amount: parseMoney(amount) } : { reason: reason.trim(), notify }), ...(bookingId ? { bookingId } : {}),
      });
      if (!accept && notify && !notified) toast.warning('Comprovante recusado, mas não consegui avisar o cliente. Fale com ele pela conversa.');
      else toast.success(accept ? 'Pagamento anotado' : notified ? 'Recusado. O robô vai explicar ao cliente.' : 'Comprovante recusado');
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
      {r.status === 'REVIEW' && refusing && (
        <div className="flex flex-col gap-4">
          <p className="text-2xl font-extrabold">Por que não vale?</p>
          <div className="grid gap-3">
            {[...(r.amount != null && missing > 0 && r.amount !== missing ? [`O comprovante é de ${brl(r.amount)} e faltam ${brl(missing)}.`] : []), ...REASONS].map((t) => (
              <BigButton key={t} aria-pressed={reason === t} className={reason === t ? 'bg-[#ffe199]' : ''} onClick={() => setReason(t)}>{t}</BigButton>
            ))}
          </div>
          <BigArea rows={5} label="Motivo (pode mudar)" value={reason} onChange={(v) => setReason(v.slice(0, 300))} />
          {r.canNotify
            ? (
              <label className="flex items-center gap-3 text-xl font-bold min-h-[56px]">
                <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} className="w-8 h-8 accent-black shrink-0" />
                O robô explica o motivo ao cliente no WhatsApp
              </label>
            )
            : <p className="text-lg">Este comprovante não veio pelo WhatsApp. Avise o cliente por outro meio.</p>}
          <div className="grid sm:grid-cols-2 gap-3">
            <BigButton tone="danger" disabled={busy || (notify && !reason.trim())} onClick={() => review(false)}>{notify ? 'Recusar e avisar' : 'Recusar'}</BigButton>
            <BigButton disabled={busy} onClick={() => setRefusing(false)}>Voltar</BigButton>
          </div>
        </div>
      )}
      {r.status === 'REVIEW' && !refusing && (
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
            <BigButton tone="danger" disabled={busy} onClick={() => setRefusing(true)}>Não vale</BigButton>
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
        {list.map((r) => <ReceiptItem key={`${r.id}-${r.status}`} r={r} missing={booking ? Math.round((booking.totalAmount - booking.amountPaid) * 100) / 100 : 0} bookings={booking ? undefined : bookings} onSaved={onSaved} />)}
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
