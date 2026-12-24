/** Google: login protegido, agenda/planilha criadas uma vez só e recuperação de falhas. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeRedis } from './helpers/fake-redis.js';

const { state } = vi.hoisted(() => {
  process.env.SESSION_ENCRYPTION_KEY = 'a'.repeat(64);
  process.env.PUBLIC_URL = 'https://painel.exemplo.com';
  return { state: { settings: null as any, bookings: [] as any[], app: [] as any[], redis: null as any } };
});
vi.mock('../lib/redis.js', () => ({ default: new Proxy({}, { get: (_t, p) => state.redis[p] }) }));
vi.mock('../lib/prisma.js', () => ({
  default: {
    appConfig: { findMany: vi.fn(async () => state.app) },
    lodgingSettings: {
      findUnique: vi.fn(async () => state.settings),
      update: vi.fn(async ({ data }: any) => Object.assign(state.settings, data)),
      upsert: vi.fn(async ({ update }: any) => { state.settings = { ...state.settings, ...update }; }),
    },
    booking: {
      findMany: vi.fn(async ({ where }: any) => state.bookings.filter((b) => (where.calendarDirty ? b.calendarDirty : b.status === where.status))),
      deleteMany: vi.fn(async ({ where }: any) => { state.bookings = state.bookings.filter((b) => !(b.id === where.id && b.status === where.status)); }),
      updateMany: vi.fn(async ({ where, data }: any) => { for (const b of state.bookings) if (!where.id || b.id === where.id) Object.assign(b, data); }),
    },
  },
}));
import { finishConnect, startConnect, syncTenant } from '../services/google-lodging.service.js';
import { encryptSecret, decryptSecret } from '../lib/secret-box.js';
import { parseDay } from '../lib/booking-rules.js';

const SCOPES = 'openid email https://www.googleapis.com/auth/calendar.app.created https://www.googleapis.com/auth/drive.file';
let calls: { method: string; url: string; body: any }[];
let reply: (method: string, url: string) => { status?: number; body?: unknown } | undefined;
const booking = (o = {}) => ({
  id: '0f8fad5b-d9cb-469f-a165-70867728950e', number: 1, status: 'ACTIVE', calendarDirty: true, updatedAt: new Date(), guestName: 'Ana', guestPhone: '', guestsCount: 1,
  room: { name: 'Quarto 1' }, checkInDate: parseDay('2026-12-24'), checkOutDate: parseDay('2026-12-26'), checkInTime: '14:00', checkOutTime: '12:00',
  dailyRate: 100, totalAmount: 200, amountPaid: 0, paymentStatus: 'PENDING', notes: '', ...o,
});

beforeEach(() => {
  calls = []; reply = () => undefined;
  state.redis = createFakeRedis();
  state.app = [{ key: 'google_oauth_client_id', value: 'x.apps.googleusercontent.com' }, { key: 'google_oauth_client_secret_enc', value: encryptSecret('segredo-teste') }];
  state.settings = { name: 'P', googleRefreshEnc: encryptSecret('r1'), googleEmail: 'a@b.c', googleCalendarId: null, googleSpreadsheetId: null };
  state.bookings = [booking()];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url: String(url), body: init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body && JSON.parse(init.body) });
    const r = reply(method, String(url)) ?? (
      url.includes('/token') ? { body: { access_token: 't', refresh_token: 'r2', scope: SCOPES } }
        : method === 'POST' && url.endsWith('/calendars') ? { body: { id: 'cal1' } }
          : method === 'POST' && /spreadsheets\?/.test(url) ? { body: { spreadsheetId: 'sh1' } }
            : { body: { sheets: [{ properties: { title: 'DEZEMBRO 2026' } }] } });
    return new Response(r.body === undefined ? '{}' : JSON.stringify(r.body), { status: r.status ?? 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('login', () => {
  it('pede só as duas permissões mínimas e volta pelo endereço do painel', async () => {
    const { url } = await startConnect('t1');
    const q = new URL(url).searchParams;
    expect(q.get('scope')).toBe(SCOPES);
    expect(q.get('redirect_uri')).toBe('https://painel.exemplo.com/api/bookings/google/callback');
  });
  it('recusa quando o navegador que volta não é o que começou, e o código só vale uma vez', async () => {
    const { nonce } = await startConnect('t1');
    await expect(finishConnect({ code: 'c', state: nonce }, undefined)).rejects.toThrow(/expirou/);
    await expect(finishConnect({ code: 'c', state: nonce }, 'outro')).rejects.toThrow(/expirou/);
    expect(await finishConnect({ code: 'c', state: nonce }, nonce)).toBe('t1');
    expect(decryptSecret(state.settings.googleRefreshEnc)).toBe('r2');
    await expect(finishConnect({ code: 'c', state: nonce }, nonce)).rejects.toThrow(/expirou/);
  });
  it('avisa quando a pessoa não marcou as caixinhas', async () => {
    reply = (_m, u) => (u.includes('/token') ? { body: { access_token: 't', refresh_token: 'r', scope: 'openid email' } } : undefined);
    const { nonce } = await startConnect('t1');
    await expect(finishConnect({ code: 'c', state: nonce }, nonce)).rejects.toThrow(/caixinhas/);
  });
});

describe('atualização', () => {
  const made = (re: RegExp) => calls.filter((c) => c.method === 'POST' && re.test(c.url)).length;

  it('cria agenda e planilha só na primeira vez', async () => {
    expect(await syncTenant('t1')).toBe('ok');
    expect(state.settings).toMatchObject({ googleCalendarId: 'cal1', googleSpreadsheetId: 'sh1', googleError: null });
    expect(state.bookings[0].calendarDirty).toBe(false);
    expect(await syncTenant('t1')).toBe('ok');
    expect(made(/\/calendars$/)).toBe(1);
    expect(made(/spreadsheets\?/)).toBe(1);
    const write = calls.filter((c) => c.url.endsWith('values:batchUpdate')).at(-1)!;
    expect(write.body.valueInputOption).toBe('RAW');
    expect(JSON.stringify(write.body.data)).toContain('Quarto 1');
  });
  it('evento novo: tenta atualizar e, se não existir, cria', async () => {
    reply = (m, u) => (m === 'PUT' && u.includes('/events/') ? { status: 404 } : undefined);
    await syncTenant('t1');
    expect(made(/\/events$/)).toBe(1);
  });
  it('reserva cancelada sai da agenda; já apagada não é erro', async () => {
    state.bookings = [booking({ status: 'CANCELLED' })];
    reply = (m) => (m === 'DELETE' ? { status: 410 } : undefined);
    expect(await syncTenant('t1')).toBe('ok');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  });
  it('reserva apagada: tira o evento e só então some do banco', async () => {
    state.bookings = [booking({ status: 'DELETED' })];
    reply = (m) => (m === 'DELETE' ? { status: 503 } : undefined);
    await expect(syncTenant('t1')).rejects.toThrow();
    expect(state.bookings).toHaveLength(1);
    reply = () => undefined;
    expect(await syncTenant('t1')).toBe('ok');
    expect(state.bookings).toHaveLength(0);
  });
  it('acesso retirado no Google: pede para conectar e não insiste', async () => {
    reply = (_m, u) => (u.includes('/token') ? { status: 400, body: { error: 'invalid_grant' } } : undefined);
    expect(await syncTenant('t1')).toBe('reconnect');
    expect(state.settings.googleError).toMatch(/entrar de novo/);
  });
  it('Google fora do ar: guarda o aviso e deixa a fila tentar de novo', async () => {
    reply = (m, u) => (m === 'PUT' && u.includes('/events/') ? { status: 503 } : undefined);
    await expect(syncTenant('t1')).rejects.toThrow();
    expect(state.bookings[0].calendarDirty).toBe(true);
    expect(state.settings.googleError).toMatch(/tentar de novo/);
  });
});
