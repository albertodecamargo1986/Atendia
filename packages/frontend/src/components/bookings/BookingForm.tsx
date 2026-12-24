import { useEffect, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { getErrorMessage } from '../../lib/errors';
import {
  addDays, brl, get, moneyText, nights as countNights, parseMoney, patch, post, weekday, type Booking, type RoomOption, type Settings,
} from '../../lib/bookings';
import { askConfirm } from '../ui/ConfirmDialog';
import { BigArea, BigButton, BigDialog, BigInput } from './Big';

export default function BookingForm({ booking, today, settings, onClose, onSaved }: {
  booking: Booking | null; today: string; settings: Settings | null; onClose: () => void; onSaved: () => void;
}) {
  const [f, setF] = useState(() => ({
    guestName: booking?.guestName ?? '', guestPhone: booking?.guestPhone ?? '', guestsCount: booking?.guestsCount ?? 1,
    checkInDate: booking?.checkInDate ?? today, checkInTime: booking?.checkInTime ?? settings?.defaultCheckIn ?? '14:00',
    checkOutDate: booking?.checkOutDate ?? addDays(today, 1), checkOutTime: booking?.checkOutTime ?? settings?.defaultCheckOut ?? '12:00',
    roomId: booking?.room?.id ?? null as string | null, rate: moneyText(booking?.dailyRate ?? 0), notes: booking?.notes ?? '',
  }));
  const [rooms, setRooms] = useState<RoomOption[]>([]);
  const [saving, setSaving] = useState(false);
  const set = (p: Partial<typeof f>) => setF((v) => ({ ...v, ...p }));

  const n = f.checkInDate && f.checkOutDate ? countNights(f.checkInDate, f.checkOutDate) : 0;
  const rate = parseMoney(f.rate);

  useEffect(() => {
    if (n < 1) return;
    let alive = true;
    get<RoomOption[]>('/availability', { from: f.checkInDate, to: f.checkOutDate, except: booking?.id })
      .then((r) => { if (alive) setRooms(r); })
      .catch((err) => { if (alive) toast.error(getErrorMessage(err)); });
    return () => { alive = false; };
  }, [f.checkInDate, f.checkOutDate, n, booking?.id]);

  const chosen = rooms.find((r) => r.id === f.roomId);
  const problem = f.guestName.trim().length < 2 ? 'Escreva o nome do hóspede.'
    : n < 1 ? 'A saída precisa ser depois da entrada.'
      : chosen && !chosen.available ? 'Este quarto está ocupado nesses dias.' : null;

  async function save() {
    if (problem) { toast.error(problem); return; }
    setSaving(true);
    const { rate: _r, ...rest } = f;
    const body = { ...rest, dailyRate: rate };
    try {
      if (booking) await patch(`/${booking.id}`, body); else await post('', body);
      toast.success(booking ? 'Reserva alterada' : 'Reserva criada');
      onSaved();
    } catch (err) { toast.error(getErrorMessage(err)); setSaving(false); }
  }

  async function cancel() {
    if (!booking || !(await askConfirm({ title: `Cancelar a reserva de ${booking.guestName}?`, description: 'O quarto fica livre. Ela continua em "Canceladas" e pode voltar.', confirmLabel: 'Sim, cancelar', cancelLabel: 'Não', danger: true }))) return;
    try { await post(`/${booking.id}/cancel`); toast.success('Reserva cancelada'); onSaved(); } catch (err) { toast.error(getErrorMessage(err)); }
  }

  return (
    <BigDialog title={booking ? `Mudar reserva nº ${booking.number}` : 'Nova reserva'} onClose={onClose}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="grid sm:grid-cols-2 gap-5">
          <BigInput label="Nome do hóspede" value={f.guestName} onChange={(e) => set({ guestName: e.target.value })} autoComplete="off" />
          <BigInput label="Telefone" type="tel" value={f.guestPhone} onChange={(e) => set({ guestPhone: e.target.value })} autoComplete="off" />
          <BigInput
            label="Dia da entrada" type="date" value={f.checkInDate} hint={f.checkInDate && weekday(f.checkInDate)}
            onChange={(e) => {
              const day = e.target.value;
              set({ checkInDate: day, ...(day && f.checkOutDate <= day ? { checkOutDate: addDays(day, Math.max(n, 1)) } : {}) });
            }}
          />
          <BigInput label="Dia da saída" type="date" min={f.checkInDate ? addDays(f.checkInDate, 1) : undefined} value={f.checkOutDate} hint={f.checkOutDate && weekday(f.checkOutDate)} onChange={(e) => set({ checkOutDate: e.target.value })} />
          <BigInput label="Hora da entrada" type="time" value={f.checkInTime} onChange={(e) => set({ checkInTime: e.target.value })} />
          <BigInput label="Hora da saída" type="time" value={f.checkOutTime} onChange={(e) => set({ checkOutTime: e.target.value })} />
        </div>

        <fieldset>
          <legend className="text-lg font-bold mb-1.5">Quarto</legend>
          {rooms.length === 0 && <p className="text-lg">Nenhum quarto cadastrado. Cadastre em "Quartos e ajustes".</p>}
          <div className="grid grid-cols-1 min-[480px]:grid-cols-2 sm:grid-cols-3 gap-3">
            {rooms.map((r) => {
              const on = r.id === f.roomId;
              return (
                <button
                  key={r.id} type="button" aria-pressed={on} disabled={!r.available && !on}
                  onClick={() => set({ roomId: on ? null : r.id, ...(on ? {} : { rate: moneyText(r.dailyRate) }) })}
                  className={`text-left rounded-xl border-[3px] px-4 py-3 min-h-[84px] ${on ? 'bg-black text-white border-black' : r.available ? 'bg-white border-black hover:bg-[#fff0cc]' : 'bg-neutral-200 border-neutral-500 text-neutral-700'}`}
                >
                  <span className="block text-xl font-extrabold">{r.name}</span>
                  <span className="block text-lg">{!r.available ? 'Ocupado' : on ? 'Escolhido' : `Livre, ${brl(r.dailyRate)}`}</span>
                </button>
              );
            })}
          </div>
        </fieldset>

        <div className="grid sm:grid-cols-2 gap-5">
          <div role="group" aria-label="Quantas pessoas">
            <p className="text-lg font-bold mb-1.5">Quantas pessoas</p>
            <div className="flex items-center gap-4">
              <BigButton aria-label="Menos uma pessoa" onClick={() => set({ guestsCount: Math.max(1, f.guestsCount - 1) })}><Minus size={26} /></BigButton>
              <span className="text-3xl font-extrabold min-w-[2ch] text-center" aria-live="polite">{f.guestsCount}</span>
              <BigButton aria-label="Mais uma pessoa" onClick={() => set({ guestsCount: Math.min(50, f.guestsCount + 1) })}><Plus size={26} /></BigButton>
            </div>
          </div>
          <BigInput label="Valor da diária (R$)" inputMode="decimal" value={f.rate} onChange={(e) => set({ rate: e.target.value })} placeholder="150,00" />
        </div>

        <BigArea label="Observações" value={f.notes} onChange={(v) => set({ notes: v })} />

        <p className="rounded-xl border-2 border-black bg-[#ffe199] px-4 py-3 text-xl">
          {n >= 1 ? <>{n} {n === 1 ? 'diária' : 'diárias'}. Total: <strong className="text-2xl">{brl(rate * n)}</strong></> : 'A saída precisa ser depois da entrada.'}
        </p>

        <BigButton type="submit" tone="ok" disabled={saving} className="min-h-[68px] !text-2xl">{saving ? 'Salvando...' : 'Salvar'}</BigButton>
        {booking && <BigButton tone="danger" onClick={cancel}>Cancelar esta reserva</BigButton>}
      </form>
    </BigDialog>
  );
}
