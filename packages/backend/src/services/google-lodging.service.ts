/**
 * Google Agenda + Planilha das reservas.
 *
 * Permissões mínimas: calendar.app.created (só a agenda que o AtendIA criar) e drive.file
 * (só os arquivos que o AtendIA criar). O sistema não enxerga e-mails, outras agendas nem outros arquivos.
 */
import crypto from 'crypto';
import type { Booking, Room } from '@prisma/client';
import prisma from '../lib/prisma.js';
import redis from '../lib/redis.js';
import { decryptSecret, encryptSecret } from '../lib/secret-box.js';
import { ValidationError } from '../lib/errors.js';
import { getPublicUrls } from '../config/index.js';
import { DEFAULT_TIMEZONE } from '../lib/wa-pacing.js';
import { addDays, brl, dayString, nightsBetween, parseDay, toCents, todayString } from '../lib/booking-rules.js';

const SCOPE_CALENDAR = 'https://www.googleapis.com/auth/calendar.app.created';
const SCOPE_FILES = 'https://www.googleapis.com/auth/drive.file';
const CLIENT_ID_KEY = 'google_oauth_client_id';
const CLIENT_SECRET_KEY = 'google_oauth_client_secret_enc';
const STATE_TTL_SEC = 600;
const TIMEOUT_MS = 20_000;

export const RECONNECT_TEXT = 'O Google pediu para entrar de novo. Clique em "Conectar com o Google".';

/** O Google recusou o acesso guardado: só uma pessoa resolve (tentar de novo não adianta). */
export class GoogleReconnectError extends Error {
  constructor() { super(RECONNECT_TEXT); }
}
class GoogleApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function redirectUri(): string {
  // Mesmo endereço do painel: o cookie criado em /google/connect precisa voltar
  return `${getPublicUrls().FRONTEND_URL}/api/bookings/google/callback`;
}

/** O Google só aceita endereço https com domínio (ou localhost, para testes). */
export function addressAccepted(): boolean {
  const u = new URL(redirectUri());
  return u.hostname === 'localhost' || (u.protocol === 'https:' && !/^[\d.]+$/.test(u.hostname));
}

async function getApp() {
  const rows = await prisma.appConfig.findMany({ where: { key: { in: [CLIENT_ID_KEY, CLIENT_SECRET_KEY] } } });
  const id = rows.find((r) => r.key === CLIENT_ID_KEY)?.value;
  const enc = rows.find((r) => r.key === CLIENT_SECRET_KEY)?.value;
  return id && enc ? { clientId: id, clientSecret: decryptSecret(enc) } : null;
}

export async function saveApp(clientId: string, clientSecret: string) {
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId.trim())) {
    throw new ValidationError('O ID do cliente termina com .apps.googleusercontent.com');
  }
  if (clientSecret.trim().length < 10) throw new ValidationError('A chave secreta parece incompleta');
  for (const [key, value] of [[CLIENT_ID_KEY, clientId.trim()], [CLIENT_SECRET_KEY, encryptSecret(clientSecret.trim())]]) {
    await prisma.appConfig.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
}

export async function googleStatus(tenantId: string) {
  const [s, app] = await Promise.all([prisma.lodgingSettings.findUnique({ where: { tenantId } }), getApp()]);
  return {
    appReady: !!app, addressReady: addressAccepted(), redirectUri: redirectUri(),
    connected: !!s?.googleRefreshEnc, email: s?.googleEmail ?? null,
    lastSyncAt: s?.googleLastSyncAt ?? null, error: s?.googleError ?? null,
    spreadsheetUrl: s?.googleSpreadsheetId ? `https://docs.google.com/spreadsheets/d/${s.googleSpreadsheetId}` : null,
    calendarUrl: s?.googleCalendarId ? 'https://calendar.google.com/calendar/r/month' : null,
  };
}

// ─── Login ───────────────────────────────────────────────────────────────────

const stateKey = (nonce: string) => `google:oauth:${crypto.createHash('sha256').update(nonce).digest('hex')}`;

export async function startConnect(tenantId: string) {
  const app = await getApp();
  if (!app) throw new ValidationError('Falta cadastrar o acesso do Google (ID do cliente e chave secreta).');
  if (!addressAccepted()) throw new ValidationError('O Google só permite o login quando o painel tem endereço seguro (https). Ligue em Administração › Domínio.');
  const nonce = crypto.randomBytes(32).toString('base64url');
  await redis.set(stateKey(nonce), tenantId, 'EX', STATE_TTL_SEC);
  const q = new URLSearchParams({
    client_id: app.clientId, redirect_uri: redirectUri(), response_type: 'code', state: nonce,
    scope: ['openid', 'email', SCOPE_CALENDAR, SCOPE_FILES].join(' '),
    // refresh_token só vem com consentimento explícito
    access_type: 'offline', prompt: 'consent',
  });
  return { url: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, nonce };
}

/** `cookieNonce` prova que quem voltou do Google é o mesmo navegador que clicou em conectar. */
export async function finishConnect(q: { code?: string; state?: string; error?: string }, cookieNonce?: string): Promise<string> {
  if (!q.state || !cookieNonce || q.state !== cookieNonce) throw new ValidationError('O pedido de conexão expirou. Tente de novo.');
  const tenantId = await redis.get(stateKey(q.state));
  await redis.del(stateKey(q.state));
  if (!tenantId) throw new ValidationError('O pedido de conexão expirou. Tente de novo.');
  if (q.error || !q.code) throw new ValidationError('A conexão com o Google foi cancelada.');
  const app = await getApp();
  if (!app) throw new ValidationError('Falta cadastrar o acesso do Google.');

  const token = await tokenRequest({
    code: q.code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: redirectUri(), grant_type: 'authorization_code',
  });
  const granted = String(token.scope ?? '').split(' ');
  if (!granted.includes(SCOPE_CALENDAR) || !granted.includes(SCOPE_FILES)) {
    throw new ValidationError('Na tela do Google, marque as duas caixinhas (agenda e arquivos) e tente de novo.');
  }
  if (!token.refresh_token) throw new ValidationError('O Google não liberou o acesso contínuo. Tente conectar de novo.');
  const email = emailFromIdToken(token.id_token);

  const before = await prisma.lodgingSettings.findUnique({ where: { tenantId } });
  // Outra conta: agenda e planilha antigas são dela; começa do zero na conta nova
  const sameAccount = !!email && before?.googleEmail === email;
  const data = {
    googleRefreshEnc: encryptSecret(token.refresh_token), googleEmail: email, googleError: null, googleLastSyncAt: null,
    ...(sameAccount ? {} : { googleCalendarId: null, googleSpreadsheetId: null }),
  };
  await prisma.lodgingSettings.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
  if (!sameAccount) await markUpcomingDirty(tenantId);
  return tenantId;
}

const markUpcomingDirty = (tenantId: string) => prisma.booking.updateMany({
  where: { tenantId, checkOutDate: { gte: addDays(parseDay(todayString())!, -31) } }, data: { calendarDirty: true },
});

function emailFromIdToken(idToken?: string): string | null {
  try {
    // Veio direto do Google por HTTPS: só leitura, não é usado para autenticar ninguém
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : null;
  } catch { return null; }
}

export async function disconnect(tenantId: string) {
  const s = await prisma.lodgingSettings.findUnique({ where: { tenantId } });
  if (!s?.googleRefreshEnc) return;
  // A agenda e a planilha continuam na conta da pessoa
  await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: decryptSecret(s.googleRefreshEnc) }), signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {});
  await prisma.lodgingSettings.update({ where: { tenantId }, data: { googleRefreshEnc: null, googleError: null } });
  // Sem Google não há mais evento para tirar: conclui as exclusões pendentes
  await prisma.booking.deleteMany({ where: { tenantId, status: 'DELETED' } });
}

async function tokenRequest(params: Record<string, string>): Promise<any> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params), signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body: any = await res.json().catch(() => ({}));
  if (res.ok) return body;
  if (body?.error === 'invalid_grant') throw new GoogleReconnectError();
  if (body?.error === 'invalid_client') throw new ValidationError('O ID do cliente ou a chave secreta do Google estão errados.');
  throw new GoogleApiError(res.status, `Google (login): ${body?.error_description || body?.error || res.status}`);
}

// ─── Atualização ─────────────────────────────────────────────────────────────

type Api = (method: string, url: string, body?: unknown) => Promise<any>;

function apiFor(accessToken: string): Api {
  return async (method, url, body) => {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 204) return null;
    const json: any = await res.json().catch(() => null);
    if (!res.ok) throw new GoogleApiError(res.status, `Google: ${json?.error?.message || res.status}`);
    return json;
  };
}

const gone = (err: unknown) => err instanceof GoogleApiError && (err.status === 404 || err.status === 410);

export async function syncTenant(tenantId: string): Promise<'skipped' | 'ok' | 'reconnect'> {
  const s = await prisma.lodgingSettings.findUnique({ where: { tenantId } });
  if (!s?.googleRefreshEnc) return 'skipped';
  try {
    const app = await getApp();
    if (!app) return 'skipped';
    const token = await tokenRequest({
      client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: decryptSecret(s.googleRefreshEnc),
    });
    const api = apiFor(token.access_token);
    await syncCalendar(api, tenantId, s.name, s.googleCalendarId);
    await syncSheet(api, tenantId, s.name, s.googleSpreadsheetId);
    await prisma.lodgingSettings.update({ where: { tenantId }, data: { googleLastSyncAt: new Date(), googleError: null } });
    return 'ok';
  } catch (err: any) {
    const reconnect = err instanceof GoogleReconnectError;
    await prisma.lodgingSettings.update({
      where: { tenantId },
      data: { googleError: reconnect ? RECONNECT_TEXT : `Não consegui atualizar o Google. Vou tentar de novo. (${String(err?.message).slice(0, 200)})` },
    }).catch(() => {});
    if (reconnect) return 'reconnect';
    throw err;
  }
}

type BookingWithRoom = Booking & { room: Pick<Room, 'name'> | null };
const paidLabel = (b: Booking) =>
  b.paymentStatus === 'PAID' ? 'PAGO' : b.paymentStatus === 'PARTIAL' ? `FALTAM ${brl((toCents(b.totalAmount) - toCents(b.amountPaid)) / 100)}` : 'NÃO PAGO';

export function calendarEvent(b: BookingWithRoom) {
  const at = (d: Date, time: string) => ({ dateTime: `${dayString(d)}T${time}:00`, timeZone: DEFAULT_TIMEZONE });
  return {
    // O id do evento é o da reserva: repetir a atualização nunca duplica
    id: b.id.replace(/-/g, ''),
    status: 'confirmed',
    summary: `${b.room?.name ?? 'Quarto a definir'} - ${b.guestName} (${paidLabel(b)})`,
    description: [
      `Reserva nº ${b.number}`, b.guestPhone && `Telefone: ${b.guestPhone}`, `Pessoas: ${b.guestsCount}`,
      `Total: ${brl(b.totalAmount)}`, `Recebido: ${brl(b.amountPaid)}`, b.notes && `Observações: ${b.notes}`,
    ].filter(Boolean).join('\n'),
    start: at(b.checkInDate, b.checkInTime), end: at(b.checkOutDate, b.checkOutTime),
  };
}

async function syncCalendar(api: Api, tenantId: string, name: string, savedId: string | null) {
  const base = 'https://www.googleapis.com/calendar/v3/calendars';
  let calendarId = savedId;
  if (calendarId) {
    try { await api('GET', `${base}/${encodeURIComponent(calendarId)}`); } catch (err) {
      if (!gone(err)) throw err;
      calendarId = null; // apagaram a agenda no Google: cria outra
    }
  }
  if (!calendarId) {
    calendarId = (await api('POST', base, { summary: `Reservas ${name}`.trim(), timeZone: DEFAULT_TIMEZONE })).id as string;
    await prisma.lodgingSettings.update({ where: { tenantId }, data: { googleCalendarId: calendarId } });
    await markUpcomingDirty(tenantId);
  }
  const events = `${base}/${encodeURIComponent(calendarId)}/events`;
  const dirty = await prisma.booking.findMany({
    where: { tenantId, calendarDirty: true }, include: { room: { select: { name: true } } }, orderBy: { updatedAt: 'asc' }, take: 300,
  });
  for (const b of dirty) {
    const ev = calendarEvent(b);
    if (b.status !== 'ACTIVE') {
      try { await api('DELETE', `${events}/${ev.id}`); } catch (err) { if (!gone(err)) throw err; }
    } else {
      try { await api('PUT', `${events}/${ev.id}`, ev); } catch (err) {
        if (!gone(err)) throw err;
        await api('POST', events, ev);
      }
    }
    if (b.status === 'DELETED') {
      await prisma.booking.deleteMany({ where: { id: b.id, status: 'DELETED' } });
      continue;
    }
    // Se mudou durante o envio, continua marcada para a próxima atualização
    await prisma.booking.updateMany({ where: { id: b.id, updatedAt: b.updatedAt }, data: { calendarDirty: false } });
  }
}

const MONTHS = ['JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO', 'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'];
const TAB_RE = new RegExp(`^(${MONTHS.join('|')}) \\d{4}$`);
export const SHEET_HEADER = ['Nº', 'HÓSPEDE', 'TELEFONE', 'QUARTO', 'ENTRADA', 'CHECK-IN', 'SAÍDA', 'CHECK-OUT', 'Nº DE DIÁRIAS',
  'VALOR DA DIÁRIA (R$)', 'VALOR TOTAL (R$)', 'RECEBIDO (R$)', 'PAGAMENTO', 'OBSERVAÇÕES'];

export const monthTab = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** Mesmas colunas da folha de papel "Controle de hóspedes", uma aba por mês. */
export function monthRows(name: string, tab: string, list: BookingWithRoom[]): (string | number)[][] {
  const short = (d: Date) => dayString(d).split('-').reverse().slice(0, 2).join('/');
  const sum = (f: (b: Booking) => unknown) => list.reduce((s, b) => s + toCents(f(b)), 0) / 100;
  return [
    [`${name || 'POUSADA'} - CONTROLE DE HÓSPEDES - ${tab}`.toUpperCase()],
    ['Preenchida pelo AtendIA. Para mudar uma reserva, use o painel: o que for escrito aqui é substituído.'],
    SHEET_HEADER,
    ...list.map((b) => [
      b.number, b.guestName, b.guestPhone, b.room?.name ?? '', short(b.checkInDate), b.checkInTime, short(b.checkOutDate), b.checkOutTime,
      nightsBetween(b.checkInDate, b.checkOutDate), Number(b.dailyRate), Number(b.totalAmount), Number(b.amountPaid), paidLabel(b), b.notes,
    ]),
    [],
    ['', '', '', '', '', '', '', '', '', 'TOTAL DO MÊS', sum((b) => b.totalAmount), sum((b) => b.amountPaid)],
  ];
}

async function syncSheet(api: Api, tenantId: string, name: string, savedId: string | null) {
  const base = 'https://sheets.googleapis.com/v4/spreadsheets';
  let sheetId = savedId;
  let tabs: { title: string }[] = [];
  const load = async (id: string) => ((await api('GET', `${base}/${id}?fields=sheets.properties(title)`)).sheets ?? []).map((x: any) => x.properties);
  if (sheetId) {
    try { tabs = await load(sheetId); } catch (err) {
      if (!gone(err) && !(err instanceof GoogleApiError && err.status === 403)) throw err;
      sheetId = null;
    }
  }
  const bookings = await prisma.booking.findMany({
    where: { tenantId, status: 'ACTIVE' }, include: { room: { select: { name: true } } },
    orderBy: [{ checkInDate: 'asc' }, { checkInTime: 'asc' }, { number: 'asc' }],
  });
  const byTab = new Map<string, BookingWithRoom[]>([[monthTab(parseDay(todayString())!), []]]);
  for (const b of bookings) {
    const tab = monthTab(b.checkInDate);
    byTab.set(tab, [...(byTab.get(tab) ?? []), b]);
  }
  if (!sheetId) {
    const first = [...byTab.keys()][0];
    sheetId = (await api('POST', `${base}?fields=spreadsheetId`, {
      properties: { title: `Controle de hóspedes ${name}`.trim(), locale: 'pt_BR', timeZone: DEFAULT_TIMEZONE },
      sheets: [{ properties: { title: first, sheetId: 1, gridProperties: { frozenRowCount: 3 } } }],
    })).spreadsheetId as string;
    await prisma.lodgingSettings.update({ where: { tenantId }, data: { googleSpreadsheetId: sheetId } });
    await api('POST', `${base}/${sheetId}:batchUpdate`, { requests: formatRequests(1) });
    tabs = [{ title: first }];
  }
  const have = new Set(tabs.map((t) => t.title));
  const missing = [...byTab.keys()].filter((t) => !have.has(t));
  if (missing.length > 0) {
    await api('POST', `${base}/${sheetId}:batchUpdate`, {
      requests: missing.flatMap((title) => {
        const id = crypto.randomInt(1000, 2_000_000_000);
        return [{ addSheet: { properties: { title, sheetId: id, gridProperties: { frozenRowCount: 3 } } } }, ...formatRequests(id)];
      }),
    });
  }
  // Mês que ficou sem reservas também é reescrito (vazio)
  for (const t of have) if (TAB_RE.test(t) && !byTab.has(t)) byTab.set(t, []);
  const names = [...byTab.keys()];
  await api('POST', `${base}/${sheetId}/values:batchClear`, { ranges: names.map((t) => `'${t}'!A1:N2000`) });
  await api('POST', `${base}/${sheetId}/values:batchUpdate`, {
    // RAW: um nome começando com "=" nunca vira fórmula
    valueInputOption: 'RAW',
    data: names.map((t) => ({ range: `'${t}'!A1`, values: monthRows(name, t, byTab.get(t)!) })),
  });
}

/** Visual da folha de papel: letra grande, cabeçalho creme, valores em reais. */
function formatRequests(sheetId: number) {
  const rgb = (r: number, g: number, b: number) => ({ red: r / 255, green: g / 255, blue: b / 255 });
  const cols = (startColumnIndex: number, endColumnIndex: number) => ({ sheetId, startColumnIndex, endColumnIndex });
  const width = (startIndex: number, endIndex: number, pixelSize: number) => ({
    updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex, endIndex }, properties: { pixelSize }, fields: 'pixelSize' },
  });
  return [
    { repeatCell: { range: cols(0, 14), cell: { userEnteredFormat: { textFormat: { fontSize: 12 }, verticalAlignment: 'MIDDLE' } }, fields: 'userEnteredFormat(textFormat.fontSize,verticalAlignment)' } },
    { repeatCell: { range: { ...cols(9, 12), startRowIndex: 3 }, cell: { userEnteredFormat: { numberFormat: { type: 'NUMBER', pattern: '#,##0.00' } } }, fields: 'userEnteredFormat.numberFormat' } },
    { repeatCell: { range: { ...cols(0, 14), startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 18 } } }, fields: 'userEnteredFormat.textFormat' } },
    { repeatCell: { range: { ...cols(0, 14), startRowIndex: 2, endRowIndex: 3 }, cell: { userEnteredFormat: { backgroundColor: rgb(255, 240, 204), textFormat: { bold: true, fontSize: 12 }, wrapStrategy: 'WRAP', horizontalAlignment: 'CENTER' } }, fields: 'userEnteredFormat(backgroundColor,textFormat,wrapStrategy,horizontalAlignment)' } },
    width(0, 1, 60), width(1, 2, 260), width(2, 4, 150), width(4, 9, 100), width(9, 12, 140), width(12, 13, 180), width(13, 14, 320),
  ];
}
