import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, Settings as Gear } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import BookingCard, { needsReview } from '../components/bookings/BookingCard';
import BookingForm from '../components/bookings/BookingForm';
import ReceiptDialog from '../components/bookings/ReceiptDialog';
import { BigButton, Sheet } from '../components/bookings/Big';
import { askConfirm } from '../components/ui/ConfirmDialog';
import { useSocketEvent } from '../hooks/useSocket';
import { getErrorMessage } from '../lib/errors';
import { brl, del, get, monthName, post, shiftMonth, type Booking, type BookingList, type Settings } from '../lib/bookings';
import { isOwnerOrAdmin, useAuthStore } from '../stores/auth';

type View = 'current' | 'month' | 'cancelled';
type Open = { kind: 'new' } | { kind: 'edit' | 'receipts'; id: string } | { kind: 'loose' } | null;
const VIEWS: [View, string][] = [['current', 'Agora e próximas'], ['month', 'Por mês'], ['cancelled', 'Canceladas']];

export default function BookingsPage() {
  const navigate = useNavigate();
  const role = useAuthStore((s) => s.user?.role);
  const [view, setView] = useState<View>('current');
  const [month, setMonth] = useState('');
  const [data, setData] = useState<BookingList | null>(null);
  const [failed, setFailed] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const mine = ++request.current;
    try {
      const d = await get<BookingList>('', { view, ...(view === 'month' ? { month } : {}) });
      if (mine === request.current) { setData(d); setFailed(false); }
    } catch (err) {
      if (mine === request.current) { setFailed(true); toast.error(getErrorMessage(err)); }
    }
  }, [view, month]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { get<Settings>('/settings').then(setSettings).catch(() => {}); }, []);
  useSocketEvent('booking:changed', () => { void load(); });

  const saved = () => { setOpen(null); void load(); };
  const today = data?.today ?? '';
  const list = data?.bookings ?? [];
  const current = open && 'id' in open ? list.find((b) => b.id === open.id) : undefined;

  function change(v: View) {
    setData(null);
    if (v === 'month') setMonth((m) => m || today.slice(0, 7) || new Date().toISOString().slice(0, 7));
    setView(v);
  }
  async function pay(b: Booking) {
    if (!(await askConfirm({ title: `${b.guestName} pagou ${brl(b.totalAmount)}?`, description: 'Confirme só depois de ver o dinheiro na conta.', confirmLabel: 'Sim, pagou', cancelLabel: 'Ainda não' }))) return;
    try { await post(`/${b.id}/paid`, { paid: true }); toast.success('Marcado como pago'); void load(); } catch (err) { toast.error(getErrorMessage(err)); }
  }
  async function restore(b: Booking) {
    try { await post(`/${b.id}/restore`); toast.success('A reserva voltou a valer'); void load(); } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function remove(b: Booking) {
    const paid = b.amountPaid > 0 ? `Atenção: já foi pago ${brl(b.amountPaid)}. ` : '';
    const other = b.status === 'ACTIVE' ? ' Se quiser só liberar o quarto e guardar o registro, toque em "Mudar" e depois em "Cancelar esta reserva".' : '';
    if (!(await askConfirm({
      title: `Apagar a reserva de ${b.guestName}?`,
      description: `${paid}Ela some do AtendIA, da agenda e da planilha, e não dá para desfazer. O cliente não é avisado.${other}`,
      confirmLabel: 'Sim, apagar', cancelLabel: 'Não', danger: true,
    }))) return;
    try { await del(`/${b.id}`); toast.success('Reserva apagada'); void load(); } catch (err) { toast.error(getErrorMessage(err)); }
  }

  const review = list.filter((b) => b.status === 'ACTIVE' && needsReview(b));
  const groups: [string, Booking[]][] = view !== 'current' ? [['', list]] : [
    ['Chegam hoje', list.filter((b) => b.checkInDate === today)],
    ['Saem hoje', list.filter((b) => b.checkOutDate === today)],
    ['Hospedados agora', list.filter((b) => b.checkInDate < today && b.checkOutDate > today)],
    ['Próximas reservas', list.filter((b) => b.checkInDate > today)],
  ];

  return (
    <Sheet
      title={settings?.name ? `Reservas ${settings.name}` : 'Reservas'}
      actions={<BigButton tone="main" onClick={() => setOpen({ kind: 'new' })} disabled={!today}><Plus size={26} aria-hidden /> Nova reserva</BigButton>}
    >
      <nav className="flex flex-wrap gap-3 mb-6" aria-label="O que mostrar">
        {VIEWS.map(([v, label]) => (
          <BigButton key={v} aria-pressed={view === v} onClick={() => change(v)} className={view === v ? '!bg-[#ffe199]' : ''}>{label}</BigButton>
        ))}
        {isOwnerOrAdmin(role) && <BigButton onClick={() => navigate('/bookings/settings')}><Gear size={24} aria-hidden /> Quartos e ajustes</BigButton>}
      </nav>

      {view === 'month' && (
        <div className="flex flex-wrap items-center gap-4 mb-6">
          <BigButton aria-label="Mês anterior" onClick={() => setMonth(shiftMonth(month, -1))}><ChevronLeft size={28} /></BigButton>
          <p className="text-2xl sm:text-3xl font-extrabold" aria-live="polite">{monthName(month)}</p>
          <BigButton aria-label="Próximo mês" onClick={() => setMonth(shiftMonth(month, 1))}><ChevronRight size={28} /></BigButton>
        </div>
      )}

      {view === 'month' && data && (
        <p className="rounded-xl border-[3px] border-black bg-[#ffe199] px-4 py-3 text-xl mb-6">
          Total do mês: <strong className="text-2xl">{brl(data.total)}</strong>. Já recebido: <strong className="text-2xl">{brl(data.received)}</strong>.
        </p>
      )}

      {data && view === 'current' && (review.length > 0 || data.looseReceipts.length > 0) && (
        <div className="rounded-2xl border-[3px] border-black bg-[#ffe199] p-4 mb-6 flex flex-col gap-3" role="status">
          <p className="text-2xl font-extrabold">Comprovantes para conferir</p>
          <div className="flex flex-wrap gap-3">
            {review.map((b) => <BigButton key={b.id} onClick={() => setOpen({ kind: 'receipts', id: b.id })}>{b.guestName}</BigButton>)}
            {data.looseReceipts.length > 0 && <BigButton onClick={() => setOpen({ kind: 'loose' })}>Sem reserva ({data.looseReceipts.length})</BigButton>}
          </div>
        </div>
      )}

      {!data && !failed && <p className="text-2xl py-10" role="status">Carregando...</p>}
      {!data && failed && <div className="py-10 flex flex-col items-start gap-4"><p className="text-2xl">Não consegui abrir as reservas.</p><BigButton onClick={load}>Tentar de novo</BigButton></div>}
      {data && list.length === 0 && (
        <p className="text-2xl py-10">{view === 'cancelled' ? 'Nenhuma reserva cancelada.' : 'Nenhuma reserva ainda. As que o robô fizer aparecem aqui sozinhas.'}</p>
      )}

      {data && groups.filter(([, g]) => g.length > 0).map(([title, g]) => (
        <section key={title} className="mb-8">
          {title && <h2 className="text-2xl sm:text-3xl font-extrabold mb-4">{title} ({g.length})</h2>}
          <div className="lodging-grid">
            {g.map((b) => (
              <BookingCard
                key={b.id} b={b} today={today} onEdit={() => setOpen({ kind: 'edit', id: b.id })} onPay={() => pay(b)}
                onReceipts={() => setOpen({ kind: 'receipts', id: b.id })} onRestore={() => restore(b)} onDelete={() => remove(b)}
              />
            ))}
          </div>
        </section>
      ))}

      {open?.kind === 'new' && <BookingForm booking={null} today={today} settings={settings} onClose={() => setOpen(null)} onSaved={saved} />}
      {open?.kind === 'edit' && current && <BookingForm booking={current} today={today} settings={settings} onClose={() => setOpen(null)} onSaved={saved} />}
      {open?.kind === 'receipts' && current && <ReceiptDialog booking={current} bookings={list} onClose={() => setOpen(null)} onSaved={load} />}
      {open?.kind === 'loose' && data && <ReceiptDialog loose={data.looseReceipts} bookings={list} onClose={() => setOpen(null)} onSaved={saved} />}
    </Sheet>
  );
}
