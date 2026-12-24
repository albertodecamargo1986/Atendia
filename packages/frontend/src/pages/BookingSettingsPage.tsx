import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Film, ImagePlus, Pencil, Plus } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { BigArea, BigButton, BigDialog, BigInput, Sheet } from '../components/bookings/Big';
import { mediaSrc } from '../components/chat/ChatParts';
import { askConfirm } from '../components/ui/ConfirmDialog';
import { getErrorMessage } from '../lib/errors';
import {
  brl, del, get, moneyText, parseMoney, patch, post, put, upload, type BotMedia, type GoogleStatus, type Room, type Settings,
} from '../lib/bookings';
import { useAuthStore } from '../stores/auth';

const MAX_MB = 16;
const fail = (err: unknown) => toast.error(getErrorMessage(err));

function Block({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border-[3px] border-black bg-white p-4 sm:p-6 mb-6">
      <h2 className="text-2xl sm:text-3xl font-extrabold">{title}</h2>
      {text && <p className="text-lg mt-1 max-w-[65ch]">{text}</p>}
      <div className="mt-5">{children}</div>
    </section>
  );
}

function RoomDialog({ room, onClose, onSaved }: { room: Room | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: room?.name ?? '', rate: moneyText(room?.dailyRate ?? 0), capacity: String(room?.capacity ?? 2), description: room?.description ?? '' });
  async function save() {
    const body = { name: f.name, dailyRate: parseMoney(f.rate), capacity: Number(f.capacity) || 1, description: f.description };
    try { if (room) await patch(`/rooms/${room.id}`, body); else await post('/rooms', body); toast.success('Quarto salvo'); onSaved(); } catch (err) { fail(err); }
  }
  async function remove() {
    if (!room || !(await askConfirm({ title: `Tirar ${room.name} da lista?`, confirmLabel: 'Sim, tirar', cancelLabel: 'Não', danger: true }))) return;
    try { await del(`/rooms/${room.id}`); onSaved(); } catch (err) { fail(err); }
  }
  return (
    <BigDialog title={room ? `Mudar ${room.name}` : 'Novo quarto'} onClose={onClose}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <BigInput label="Nome ou número" placeholder="Quarto 1" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <BigInput label="Valor da diária (R$)" inputMode="decimal" placeholder="150,00" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} />
        <BigInput label="Cabem quantas pessoas" type="number" min={1} max={50} value={f.capacity} onChange={(e) => setF({ ...f, capacity: e.target.value })} />
        <BigArea label="O que tem no quarto (o robô conta para o cliente)" value={f.description} onChange={(v) => setF({ ...f, description: v })} />
        <BigButton type="submit" tone="ok">Salvar</BigButton>
        {room && <BigButton tone="danger" onClick={remove}>Tirar este quarto</BigButton>}
      </form>
    </BigDialog>
  );
}

function MediaDialog({ media, file, rooms, onClose, onSaved }: { media?: BotMedia; file?: File; rooms: Room[]; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState(media?.title ?? '');
  const [roomId, setRoomId] = useState(media?.roomId ?? '');
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      if (media) await patch(`/media/${media.id}`, { title, roomId: roomId || null, description: media.description });
      else await upload('/media', { title, roomId, file: file! });
      toast.success('Arquivo salvo'); onSaved();
    } catch (err) { fail(err); setBusy(false); }
  }
  async function remove() {
    if (!media || !(await askConfirm({ title: `Tirar "${media.title}"?`, description: 'O robô não manda mais este arquivo.', confirmLabel: 'Sim, tirar', cancelLabel: 'Não', danger: true }))) return;
    try { await del(`/media/${media.id}`); onSaved(); } catch (err) { fail(err); }
  }
  return (
    <BigDialog title={media ? 'Mudar arquivo' : 'Novo arquivo'} onClose={onClose}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {file && <p className="text-lg">Arquivo: <strong className="break-all">{file.name}</strong></p>}
        <BigInput label="O que aparece neste arquivo?" hint="O cliente vê este texto junto, e o robô usa para saber quando mandar." placeholder="Cama e janela do Quarto 1" value={title} onChange={(e) => setTitle(e.target.value)} />
        <label className="text-lg font-bold">De qual quarto?
          <select value={roomId} onChange={(e) => setRoomId(e.target.value)} className="block mt-1.5 w-full min-h-[56px] px-3 rounded-xl border-2 border-black text-xl">
            <option value="">Da pousada toda</option>
            {rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
        <BigButton type="submit" tone="ok" disabled={busy}>{busy ? 'Enviando, aguarde...' : 'Salvar'}</BigButton>
        {media && <BigButton tone="danger" onClick={remove}>Tirar este arquivo</BigButton>}
      </form>
    </BigDialog>
  );
}

function GoogleBlock() {
  const isOwner = useAuthStore((s) => s.user?.role) === 'SUPER_ADMIN';
  const [g, setG] = useState<GoogleStatus | null>(null);
  const [app, setApp] = useState({ clientId: '', clientSecret: '' });
  const [params, setParams] = useSearchParams();
  const load = useCallback(() => get<GoogleStatus>('/google').then(setG).catch(fail), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const result = params.get('google');
    if (!result) return;
    if (result === 'ok') toast.success('Google conectado. A agenda e a planilha ficam prontas em instantes.');
    else toast.error(params.get('motivo') || 'Não consegui conectar com o Google.');
    setParams({}, { replace: true });
  }, [params, setParams]);

  if (!g) return null;
  async function connect() {
    try { window.location.href = (await post<{ url: string }>('/google/connect')).url; } catch (err) { fail(err); }
  }
  async function saveApp() {
    try { setG(await put<GoogleStatus>('/google/app', app)); setApp({ clientId: '', clientSecret: '' }); toast.success('Acesso do Google salvo'); } catch (err) { fail(err); }
  }
  async function disconnect() {
    if (!(await askConfirm({ title: 'Desligar o Google?', description: 'A agenda e a planilha continuam na conta, mas param de ser atualizadas.', confirmLabel: 'Sim, desligar', cancelLabel: 'Não', danger: true }))) return;
    try { setG(await del<GoogleStatus>('/google')); } catch (err) { fail(err); }
  }

  const link = 'inline-flex items-center min-h-[56px] px-5 rounded-xl border-2 border-black text-lg sm:text-xl font-bold hover:bg-neutral-100';
  return (
    <Block title="Google Agenda e planilha" text="Entre com a conta do Google uma vez. O sistema cria uma agenda e uma planilha só das reservas e mantém as duas atualizadas. Ele não vê e-mails, outras agendas nem outros arquivos.">
      {g.error && <p className="text-lg rounded-xl border-2 border-black bg-[#ffe199] px-4 py-3 mb-4">{g.error}</p>}
      {g.connected && !(g.error && g.error.startsWith('O Google pediu')) ? (
        <div className="flex flex-col gap-4">
          <p className="text-xl font-bold">Conectado{g.email ? ` com ${g.email}` : ''}.</p>
          {g.lastSyncAt && <p className="text-lg">Última atualização: {new Date(g.lastSyncAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</p>}
          <div className="flex flex-wrap gap-3">
            {g.spreadsheetUrl && <a className={link} href={g.spreadsheetUrl} target="_blank" rel="noreferrer">Abrir planilha</a>}
            {g.calendarUrl && <a className={link} href={g.calendarUrl} target="_blank" rel="noreferrer">Abrir agenda</a>}
            <BigButton onClick={() => post('/google/sync').then(() => { toast.success('Atualizando. Leva alguns segundos.'); setTimeout(load, 15_000); }).catch(fail)}>Atualizar agora</BigButton>
            <BigButton tone="danger" onClick={disconnect}>Desligar</BigButton>
          </div>
        </div>
      ) : g.appReady && g.addressReady
        ? <BigButton tone="main" onClick={connect}>Conectar com o Google</BigButton>
        : (
          <div className="text-lg">
            <p className="font-bold">Falta preparar, uma única vez:</p>
            <ul className="list-disc pl-6 mt-1">
              {!g.addressReady && <li>Ligar o endereço seguro (https) em Administração, Domínio.</li>}
              {!g.appReady && <li>Cadastrar o acesso do Google{isOwner ? ' nos campos abaixo.' : '. Peça para quem cuida do sistema.'}</li>}
            </ul>
          </div>
        )}
      {isOwner && !g.connected && (
        <details className="mt-5 rounded-xl border-2 border-black p-4" open={!g.appReady && g.addressReady}>
          <summary className="text-lg font-bold cursor-pointer min-h-[44px]">Acesso do Google (só para quem cuida do sistema)</summary>
          <ol className="list-decimal pl-6 text-lg mt-3 space-y-1">
            <li>Em console.cloud.google.com, crie um projeto e ative Google Calendar API e Google Sheets API.</li>
            <li>Na tela de consentimento, escolha "Externo" e depois publique o app (em "Teste", o Google desconecta a cada 7 dias).</li>
            <li>Em Credenciais, crie um ID do cliente OAuth do tipo "Aplicativo da Web" com este endereço de retorno: <code className="font-bold break-all select-all">{g.redirectUri}</code></li>
            <li>Copie o ID e a chave secreta para cá.</li>
          </ol>
          <form className="flex flex-col gap-4 mt-4" onSubmit={(e) => { e.preventDefault(); void saveApp(); }}>
            <BigInput label="ID do cliente" value={app.clientId} onChange={(e) => setApp({ ...app, clientId: e.target.value })} autoComplete="off" />
            <BigInput label="Chave secreta" type="password" value={app.clientSecret} onChange={(e) => setApp({ ...app, clientSecret: e.target.value })} autoComplete="new-password" hint={g.appReady ? 'Já existe uma salva. Preencha só para trocar.' : undefined} />
            <BigButton type="submit" disabled={!app.clientId || !app.clientSecret}>Salvar acesso</BigButton>
          </form>
        </details>
      )}
    </Block>
  );
}

export default function BookingSettingsPage() {
  const navigate = useNavigate();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [media, setMedia] = useState<BotMedia[]>([]);
  const [s, setS] = useState<Settings | null>(null);
  const [room, setRoom] = useState<Room | 'new' | null>(null);
  const [item, setItem] = useState<{ media?: BotMedia; file?: File } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const [r, m] = await Promise.all([get<Room[]>('/rooms'), get<BotMedia[]>('/media')]);
      setRooms(r); setMedia(m);
    } catch (err) { fail(err); }
  }, []);
  useEffect(() => { void load(); get<Settings>('/settings').then(setS).catch(fail); }, [load]);
  const saved = () => { setRoom(null); setItem(null); void load(); };

  function pick(file?: File) {
    if (!file) return;
    if (file.size > MAX_MB * 1024 * 1024) { toast.error(`Arquivo muito grande. O WhatsApp aceita até ${MAX_MB} MB: grave um vídeo mais curto.`); return; }
    if (!/\.(jpe?g|png|webp|mp4)$/i.test(file.name)) { toast.error('Use foto (JPG ou PNG) ou vídeo MP4.'); return; }
    setItem({ file });
  }
  async function saveSettings(next: Settings) {
    try { setS(await put<Settings>('/settings', next)); toast.success('Salvo'); } catch (err) { fail(err); }
  }

  return (
    <Sheet title="Quartos e ajustes" actions={<BigButton onClick={() => navigate('/bookings')}><ArrowLeft size={24} aria-hidden /> Voltar às reservas</BigButton>}>
      <Block title="Quartos">
        <div className="lodging-grid mb-4">
          {rooms.map((r) => (
            <div key={r.id} className="rounded-xl border-2 border-black p-4 flex items-center justify-between gap-3">
              <div className="min-w-0"><p className="text-2xl font-extrabold break-words">{r.name}</p><p className="text-lg">{brl(r.dailyRate)}, até {r.capacity} {r.capacity === 1 ? 'pessoa' : 'pessoas'}</p></div>
              <BigButton onClick={() => setRoom(r)} aria-label={`Mudar ${r.name}`}><Pencil size={22} aria-hidden /> Mudar</BigButton>
            </div>
          ))}
        </div>
        <BigButton tone="main" onClick={() => setRoom('new')}><Plus size={26} aria-hidden /> Novo quarto</BigButton>
      </Block>

      <Block title="Fotos e vídeos do robô" text={`O robô manda estes arquivos quando o cliente pede para ver. Foto JPG ou PNG, vídeo MP4 de até ${MAX_MB} MB.`}>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-4">
          {media.map((m) => (
            <button key={m.id} type="button" onClick={() => setItem({ media: m })} className="text-left rounded-xl border-2 border-black overflow-hidden hover:bg-[#fff0cc]">
              {m.mediaType === 'IMAGE'
                ? <img src={mediaSrc(m.mediaUrl)} alt="" loading="lazy" className="w-full aspect-[4/3] object-cover" />
                : <span className="w-full aspect-[4/3] bg-black text-white flex items-center justify-center"><Film size={48} aria-hidden /></span>}
              <span className="block p-3 text-lg font-bold leading-tight">{m.title}<span className="block font-normal">{m.mediaType === 'VIDEO' ? 'Vídeo' : 'Foto'}, {m.room?.name ?? 'pousada toda'}</span></span>
            </button>
          ))}
        </div>
        <input ref={input} type="file" accept="image/jpeg,image/png,image/webp,video/mp4" className="hidden" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
        <BigButton tone="main" onClick={() => input.current?.click()}><ImagePlus size={26} aria-hidden /> Anexar foto ou vídeo</BigButton>
      </Block>

      {s && (
        <Block title="Pix, horários, responsável e robô">
          <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); void saveSettings(s); }}>
            <div className="grid sm:grid-cols-2 gap-5">
              <BigInput label="Nome do lugar" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} />
              <BigInput label="Chave Pix" value={s.pixKey} onChange={(e) => setS({ ...s, pixKey: e.target.value })} autoComplete="off" />
              <BigInput label="Nome completo de quem recebe o Pix" hint="Igual aparece no banco. Ajuda a conferir o comprovante." value={s.pixHolderName} onChange={(e) => setS({ ...s, pixHolderName: e.target.value })} autoComplete="off" />
              <span className="hidden sm:block" />
              <BigInput label="Hora normal de entrada" type="time" value={s.defaultCheckIn} onChange={(e) => setS({ ...s, defaultCheckIn: e.target.value })} />
              <BigInput label="Hora normal de saída" type="time" value={s.defaultCheckOut} onChange={(e) => setS({ ...s, defaultCheckOut: e.target.value })} />
              <BigInput label="Quem atende em pessoa" hint="Nome que o robô fala ao cliente." value={s.contactName} onChange={(e) => setS({ ...s, contactName: e.target.value })} autoComplete="off" />
              <BigInput label="Celular dessa pessoa (com DDD)" type="tel" hint="O robô manda este WhatsApp quando o cliente pede para falar com alguém. Não use o mesmo número do robô." value={s.contactPhone} onChange={(e) => setS({ ...s, contactPhone: e.target.value })} autoComplete="off" />
            </div>
            <label className="flex items-center gap-4 text-xl font-bold min-h-[56px]">
              <input type="checkbox" className="w-8 h-8 accent-black shrink-0" checked={s.botEnabled} onChange={(e) => setS({ ...s, botEnabled: e.target.checked })} />
              O robô pode fazer reservas e ler comprovantes
            </label>
            <BigButton type="submit" tone="ok">Salvar</BigButton>
          </form>
        </Block>
      )}

      <GoogleBlock />

      {room && <RoomDialog room={room === 'new' ? null : room} onClose={() => setRoom(null)} onSaved={saved} />}
      {item && <MediaDialog {...item} rooms={rooms} onClose={() => setItem(null)} onSaved={saved} />}
    </Sheet>
  );
}
