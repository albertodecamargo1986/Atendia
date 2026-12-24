import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import multer from 'multer';
import { z } from 'zod';
import * as svc from '../services/booking.service.js';
import { reviewReceiptAndNotify } from '../services/receipt.service.js';
import * as google from '../services/google-lodging.service.js';
import prisma from '../lib/prisma.js';
import { STAFF_ONLY_REASONS } from '../lib/booking-rules.js';
import { authMiddleware, requireRole, requireTenantAdmin } from '../middlewares/auth.js';
import { tenantMiddleware } from '../middlewares/tenant.js';
import { asyncHandler } from '../middlewares/async-handler.js';
import { AppError, ValidationError, uploadFilterError } from '../lib/errors.js';
import { tenantUploadDir, tenantUploadUrl } from '../lib/uploads.js';
import { getPublicUrls } from '../config/index.js';
import { queueGoogleSync } from '../workers/lodging-queue.js';

/** Limite do WhatsApp para vídeo; abaixo dos 20 MB aceitos pelo Caddy. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const OAUTH_COOKIE = 'google_oauth';
const COOKIE_PATH = '/api/bookings/google';

const router = Router();

// Volta do login do Google: vem sem o token do painel; a prova é o cookie criado no início
router.get('/google/callback', asyncHandler(async (req: Request, res: Response) => {
  const one = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const back = `${getPublicUrls().FRONTEND_URL}/bookings/settings`;
  res.clearCookie(OAUTH_COOKIE, { path: COOKIE_PATH });
  try {
    const tenantId = await google.finishConnect(
      { code: one(req.query.code), state: one(req.query.state), error: one(req.query.error) }, req.cookies?.[OAUTH_COOKIE],
    );
    await queueGoogleSync(tenantId);
    res.redirect(`${back}?google=ok`);
  } catch (err) {
    if (!(err instanceof AppError)) console.error('[Google] conexão falhou:', (err as Error)?.message);
    const msg = err instanceof AppError ? err.message : 'Não consegui conectar com o Google. Tente de novo.';
    res.redirect(`${back}?google=erro&motivo=${encodeURIComponent(msg)}`);
  }
}));

router.use(authMiddleware, tenantMiddleware);
const tenant = (req: Request) => req.user!.tenantId;

// ─── Configuração ────────────────────────────────────────────────────────────

const publicSettings = (s: Awaited<ReturnType<typeof svc.getSettings>>) => ({
  name: s.name, pixKey: s.pixKey, pixHolderName: s.pixHolderName,
  defaultCheckIn: s.defaultCheckIn, defaultCheckOut: s.defaultCheckOut, botEnabled: s.botEnabled,
});
router.get('/settings', asyncHandler(async (req, res) => { res.json(publicSettings(await svc.getSettings(tenant(req)))); }));
router.put('/settings', requireTenantAdmin, asyncHandler(async (req, res) => {
  res.json(publicSettings(await svc.updateSettings(tenant(req), req.body)));
}));

router.get('/rooms', asyncHandler(async (req, res) => { res.json(await svc.listRooms(tenant(req))); }));
router.post('/rooms', requireTenantAdmin, asyncHandler(async (req, res) => { res.status(201).json(await svc.createRoom(tenant(req), req.body)); }));
router.patch('/rooms/:id', requireTenantAdmin, asyncHandler(async (req, res) => { res.json(await svc.updateRoom(tenant(req), req.params.id, req.body)); }));
router.delete('/rooms/:id', requireTenantAdmin, asyncHandler(async (req, res) => { await svc.deleteRoom(tenant(req), req.params.id); res.json({ ok: true }); }));

// ─── Google ──────────────────────────────────────────────────────────────────

router.get('/google', asyncHandler(async (req, res) => { res.json(await google.googleStatus(tenant(req))); }));
router.put('/google/app', requireRole('SUPER_ADMIN'), asyncHandler(async (req, res) => {
  const body = z.object({ clientId: z.string(), clientSecret: z.string() }).parse(req.body);
  await google.saveApp(body.clientId, body.clientSecret);
  res.json(await google.googleStatus(tenant(req)));
}));
router.post('/google/connect', requireTenantAdmin, asyncHandler(async (req, res) => {
  const { url, nonce } = await google.startConnect(tenant(req));
  res.cookie(OAUTH_COOKIE, nonce, {
    httpOnly: true, sameSite: 'lax', secure: getPublicUrls().COOKIE_SECURE, maxAge: 600_000, path: COOKIE_PATH,
  });
  res.json({ url });
}));
router.post('/google/sync', requireTenantAdmin, asyncHandler(async (req, res) => { await queueGoogleSync(tenant(req)); res.json({ ok: true }); }));
router.delete('/google', requireTenantAdmin, asyncHandler(async (req, res) => {
  await google.disconnect(tenant(req));
  res.json(await google.googleStatus(tenant(req)));
}));

// ─── Arquivos ────────────────────────────────────────────────────────────────

const TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.pdf': 'application/pdf' };
const uploader = (allowed: string[], message: string) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MEDIA_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (allowed.includes(path.extname(file.originalname || '').toLowerCase())) cb(null, true);
    else cb(uploadFilterError(message));
  },
}).single('file');
const mediaUpload = uploader(['.jpg', '.jpeg', '.png', '.webp', '.mp4'], 'Use foto (JPG ou PNG) ou vídeo MP4.');
const receiptUpload = uploader(['.jpg', '.jpeg', '.png', '.webp', '.pdf'], 'Use foto (JPG ou PNG) ou PDF.');

/** Confere o conteúdo de verdade (não só o nome) e grava. Fotos são reduzidas e perdem a localização (GPS). */
async function store(req: Request) {
  const file = req.file;
  if (!file) throw new ValidationError('Escolha um arquivo');
  const ext = path.extname(file.originalname).toLowerCase();
  let buffer = file.buffer;
  let outExt = ext;
  if (ext === '.mp4') {
    if (buffer.subarray(4, 8).toString('latin1') !== 'ftyp') throw new ValidationError('Este vídeo não é um MP4 válido');
  } else if (ext === '.pdf') {
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ValidationError('Este PDF não é válido');
  } else {
    const sharp = (await import('sharp')).default;
    buffer = await sharp(buffer).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
      .catch(() => { throw new ValidationError('Não consegui abrir esta foto. Tente outra.'); });
    outExt = '.jpg';
  }
  const name = `${crypto.randomUUID()}${outExt}`;
  await fs.writeFile(path.join(tenantUploadDir(tenant(req)), name), buffer);
  return {
    buffer,
    mediaUrl: tenantUploadUrl(tenant(req), name),
    mediaType: outExt === '.mp4' ? 'VIDEO' as const : outExt === '.pdf' ? 'DOCUMENT' as const : 'IMAGE' as const,
    mimetype: TYPES[outExt], size: buffer.length,
  };
}

router.get('/media', asyncHandler(async (req, res) => { res.json(await svc.listMedia(tenant(req))); }));
router.post('/media', requireTenantAdmin, mediaUpload, asyncHandler(async (req, res) => {
  const meta = svc.mediaMetaSchema.parse({ title: req.body.title, description: req.body.description, roomId: req.body.roomId || null });
  const { mediaUrl, mediaType, mimetype, size } = await store(req);
  res.status(201).json(await svc.createMedia(tenant(req), meta, { mediaUrl, mediaType: mediaType as 'IMAGE' | 'VIDEO', mimetype, size }));
}));
router.patch('/media/:id', requireTenantAdmin, asyncHandler(async (req, res) => { res.json(await svc.updateMedia(tenant(req), req.params.id, req.body)); }));
router.delete('/media/:id', requireTenantAdmin, asyncHandler(async (req, res) => { await svc.deleteMedia(tenant(req), req.params.id); res.json({ ok: true }); }));

// ─── Reservas ────────────────────────────────────────────────────────────────

router.get('/', asyncHandler(async (req, res) => {
  const q = z.object({ view: z.enum(['current', 'month', 'cancelled']).optional(), month: z.string().regex(/^\d{4}-\d{2}$/).optional() }).parse(req.query);
  res.json(await svc.listBookings(tenant(req), q));
}));
router.get('/availability', asyncHandler(async (req, res) => {
  const q = z.object({ from: z.string(), to: z.string(), except: z.string().optional() }).parse(req.query);
  res.json(await svc.availableRooms(tenant(req), q.from, q.to, q.except));
}));
router.post('/', asyncHandler(async (req, res) => { res.status(201).json(await svc.createBooking(tenant(req), req.body, { actor: 'HUMAN' })); }));
router.patch('/:id', asyncHandler(async (req, res) => { res.json(await svc.updateBooking(tenant(req), req.params.id, req.body, 'HUMAN')); }));
router.delete('/:id', asyncHandler(async (req, res) => { await svc.deleteBooking(tenant(req), req.params.id); res.json({ ok: true }); }));
router.post('/:id/cancel', asyncHandler(async (req, res) => { res.json(await svc.cancelBooking(tenant(req), req.params.id, 'HUMAN')); }));
router.post('/:id/restore', asyncHandler(async (req, res) => { res.json(await svc.restoreBooking(tenant(req), req.params.id)); }));
router.post('/:id/paid', asyncHandler(async (req, res) => {
  const { paid } = z.object({ paid: z.boolean() }).parse(req.body);
  res.json(await svc.setPaid(tenant(req), req.params.id, paid));
}));
router.post('/:id/receipts', receiptUpload, asyncHandler(async (req, res) => {
  const booking = await svc.getBooking(tenant(req), req.params.id);
  const f = await store(req);
  await prisma.bookingReceipt.create({
    data: {
      tenantId: tenant(req), bookingId: booking.id, mediaUrl: f.mediaUrl, mediaType: f.mediaType,
      fileHash: crypto.createHash('sha256').update(f.buffer).digest('hex'), status: 'REVIEW', reason: STAFF_ONLY_REASONS.attached,
    },
  });
  svc.bookingChanged(tenant(req), booking.id);
  res.status(201).json(await svc.getBooking(tenant(req), booking.id));
}));
router.post('/receipts/:id/review', asyncHandler(async (req, res) => { res.json(await reviewReceiptAndNotify(tenant(req), req.params.id, req.body)); }));

export default router;
