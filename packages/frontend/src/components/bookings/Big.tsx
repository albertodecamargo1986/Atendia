/**
 * Peças grandes das Reservas, para quem enxerga pouco: letra a partir de 18px, preto no branco,
 * botões altos, e toda informação de cor também escrita em palavras.
 */
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useId, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react';

const SIZE_KEY = 'atendia_reservas_letra';
const SIZES = [1, 1.2, 1.4];

function readSize() {
  try { return Math.min(Math.max(Number(localStorage.getItem(SIZE_KEY)) || 0, 0), SIZES.length - 1); } catch { return 0; }
}

/** Folha branca (igual ao papel), sempre clara, com letra que aumenta. */
export function Sheet({ children, title, actions }: { children: ReactNode; title: string; actions?: ReactNode }) {
  const [size, setSize] = useState(readSize);
  const change = (n: number) => {
    setSize(n);
    try { localStorage.setItem(SIZE_KEY, String(n)); } catch { /* sem armazenamento */ }
  };
  return (
    <div className="lodging rounded-2xl p-4 sm:p-6" style={{ zoom: SIZES[size] }}>
      <header className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <h1 className="text-3xl sm:text-4xl font-extrabold text-balance">{title}</h1>
        <div className="flex flex-wrap gap-3">
          {actions}
          <BigButton onClick={() => change((size + 1) % SIZES.length)} aria-label="Mudar o tamanho da letra">
            <span aria-hidden className="text-lg">A</span><span aria-hidden className="text-3xl leading-none">A</span>
            {size === SIZES.length - 1 ? 'Letra normal' : 'Letra maior'}
          </BigButton>
        </div>
      </header>
      {children}
    </div>
  );
}

type Tone = 'plain' | 'main' | 'ok' | 'danger';
const TONES: Record<Tone, string> = {
  plain: 'bg-white text-black border-black hover:bg-neutral-100',
  main: 'bg-black text-white border-black hover:bg-neutral-800',
  ok: 'bg-[#0b6b2e] text-white border-[#0b6b2e] hover:bg-[#095524]',
  danger: 'bg-white text-[#a30f0f] border-[#a30f0f] hover:bg-red-50',
};

export function BigButton({ tone = 'plain', className = '', type = 'button', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone }) {
  return (
    <button
      type={type}
      className={`btn-press inline-flex items-center justify-center gap-2 min-h-[56px] px-5 py-2 rounded-xl border-2 text-lg sm:text-xl font-bold disabled:opacity-50 ${TONES[tone]} ${className}`}
      {...p}
    />
  );
}

export function BigDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/70" />
        <Dialog.Content
          aria-describedby={undefined}
          // Toque fora não fecha: evita perder o que já foi escrito
          onInteractOutside={(e) => e.preventDefault()}
          className="lodging fixed z-[81] inset-0 sm:inset-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:w-[calc(100%-2rem)] sm:max-w-3xl sm:max-h-[94vh] overflow-y-auto sm:rounded-2xl p-5 sm:p-7 focus:outline-none"
        >
          <div className="flex items-start justify-between gap-4 mb-5">
            <Dialog.Title className="text-2xl sm:text-3xl font-extrabold text-balance">{title}</Dialog.Title>
            <Dialog.Close asChild><BigButton className="shrink-0"><X size={26} aria-hidden /> Fechar</BigButton></Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const FIELD = 'w-full min-h-[56px] px-4 py-2 rounded-xl border-2 border-black text-xl font-semibold';

export function BigInput({ label, hint, className = '', ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  const id = useId();
  return (
    <div className={className}>
      <label htmlFor={id} className="block text-lg font-bold mb-1.5">{label}</label>
      <input id={id} aria-describedby={hint ? `${id}-h` : undefined} className={FIELD} {...p} />
      {hint && <p id={`${id}-h`} className="text-base mt-1">{hint}</p>}
    </div>
  );
}

export function BigArea({ label, value, onChange, rows = 2 }: { label: string; value: string; onChange: (v: string) => void; rows?: number }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="block text-lg font-bold mb-1.5">{label}</label>
      <textarea id={id} rows={rows} value={value} onChange={(e) => onChange(e.target.value)} className={FIELD} />
    </div>
  );
}
