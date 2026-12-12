import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import { parse } from '../../lib/validate.js';
import { decrypt } from '../../lib/crypto.js';
import { csvEscape } from '../../lib/csv.js';
import { renderTablePdf } from '../assets/assets.documents.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../lib/errors.js';

const router = Router();
router.use('/api/reports/custom', authenticate);
router.use('/api/reports/schedules', authenticate);

const sourceNames = ['assets', 'credentials', 'users', 'audit-logs'] as const;
const operators = ['equals', 'not-equals', 'contains', 'greater-than', 'less-than', 'before', 'after'] as const;
const configSchema = z.object({
  source: z.enum(sourceNames),
  columns: z.array(z.string()).min(1).max(12),
  filters: z.array(z.object({ field: z.string(), operator: z.enum(operators), value: z.union([z.string(), z.number(), z.boolean()]) })).default([]),
  groupBy: z.string().optional(),
  sortBy: z.string().optional(),
  sortDirection: z.enum(['asc', 'desc']).default('asc'),
});
const saveSchema = configSchema.extend({ name: z.string().trim().min(1).max(120), description: z.string().max(500).optional() });
const shareSchema = z.object({ userId: z.string().optional(), role: z.enum(['SUPER_ADMIN', 'MANAGER', 'MEMBER', 'VIEWER']).optional(), permission: z.enum(['RUN', 'MANAGE']).default('RUN') }).refine((value) => Boolean(value.userId) !== Boolean(value.role));
const scheduleSchema = z.object({
  frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  dayOfWeek: z.coerce.number().int().min(0).max(6).optional(),
  dayOfMonth: z.coerce.number().int().min(1).max(31).optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().min(1).max(80).default('Africa/Lagos'),
  format: z.enum(['PDF', 'CSV']).default('PDF'),
  recipients: z.array(z.email()).min(1).max(50),
  enabled: z.boolean().default(true),
});
const exportFormatSchema = z.enum(['pdf', 'csv']).default('csv');
const fields = {
  assets: ['assetId', 'name', 'category', 'status', 'location', 'department', 'assignee', 'purchaseCost', 'bookValue', 'createdAt'],
  credentials: ['friendlyName', 'type', 'systemHost', 'owner', 'passwordHealth', 'expiresAt', 'lastUpdated'],
  users: ['name', 'email', 'role', 'department', 'status', 'lastLoginAt', 'failedAttempts', 'twoFactorEnabled'],
  'audit-logs': ['timestamp', 'user', 'action', 'entityType', 'targetId'],
} as const;

function zonedParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { year: Number(values.year), month: Number(values.month), day: Number(values.day), hour: Number(values.hour), minute: Number(values.minute) };
}

function atZonedTime(year: number, month: number, day: number, hour: number, minute: number, timezone: string): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let timestamp = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const observed = zonedParts(new Date(timestamp), timezone);
    timestamp += target - Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute);
  }
  return new Date(timestamp);
}

type ScheduleTiming = {
  frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  dayOfWeek?: number | null;
  dayOfMonth?: number | null;
  time: string;
  timezone: string;
};

export function calculateNextScheduleRun(schedule: ScheduleTiming, now: Date): Date {
  let localNow: ReturnType<typeof zonedParts>;
  try {
    localNow = zonedParts(now, schedule.timezone);
  } catch {
    throw new ValidationError('timezone must be a valid IANA timezone');
  }
  const [hour, minute] = schedule.time.split(':').map(Number);
  for (let offset = 0; offset <= 370; offset++) {
    const day = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + offset));
    if (schedule.frequency === 'WEEKLY' && day.getUTCDay() !== schedule.dayOfWeek) continue;
    if (schedule.frequency === 'MONTHLY') {
      const lastDay = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
      if (day.getUTCDate() !== Math.min(schedule.dayOfMonth!, lastDay)) continue;
    }
    const candidate = atZonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, schedule.timezone);
    if (candidate > now) return candidate;
  }
  throw new ValidationError('Could not calculate the next schedule run');
}

function assertConfigFields(config: z.infer<typeof configSchema>) {
  const allowed = fields[config.source] as readonly string[];
  for (const field of [...config.columns, ...config.filters.map((item) => item.field), ...(config.groupBy ? [config.groupBy] : []), ...(config.sortBy ? [config.sortBy] : [])]) {
    if (!allowed.includes(field)) throw new ValidationError(`Field "${field}" is not available for ${config.source}`);
  }
}

async function loadRows(source: z.infer<typeof configSchema>['source']): Promise<Record<string, unknown>[]> {
  if (source === 'assets') {
    const records = await prisma.asset.findMany({ where: { deletedAt: null }, take: 10_000, orderBy: { createdAt: 'desc' }, select: { assetId: true, name: true, status: true, location: true, purchaseCost: true, createdAt: true, category: { select: { name: true } }, department: { select: { name: true } }, assignee: { select: { name: true } } } });
    return records.map((r) => ({ assetId: r.assetId, name: r.name, category: r.category.name, status: r.status, location: r.location, department: r.department?.name ?? null, assignee: r.assignee?.name ?? null, purchaseCost: r.purchaseCost === null ? null : Number(r.purchaseCost), bookValue: null, createdAt: r.createdAt }));
  }
  if (source === 'credentials') {
    const records = await prisma.credential.findMany({
      where: { deletedAt: null }, take: 10_000, orderBy: { createdAt: 'desc' },
      select: { friendlyName: true, credType: true, systemHost: true, expiresAt: true, updatedAt: true, encryptedValue: true, iv: true, authTag: true, keyVersion: true, createdBy: { select: { name: true } } },
    });
    return records.map((r) => {
      const secret = decrypt({ encryptedValue: r.encryptedValue, iv: r.iv, authTag: r.authTag, keyVersion: r.keyVersion });
      const classes = [/[a-z]/.test(secret), /[A-Z]/.test(secret), /\d/.test(secret), /[^A-Za-z0-9]/.test(secret)].filter(Boolean).length;
      const passwordHealth = secret.length < 8 || classes < 2 ? 'Weak' : secret.length < 12 || classes < 3 ? 'Fair' : secret.length < 16 ? 'Good' : 'Strong';
      return { friendlyName: r.friendlyName, type: r.credType, systemHost: r.systemHost, owner: r.createdBy.name, passwordHealth, expiresAt: r.expiresAt, lastUpdated: r.updatedAt };
    });
  }
  if (source === 'users') {
    const records = await prisma.user.findMany({ where: { deletedAt: null }, take: 10_000, orderBy: { name: 'asc' }, select: { name: true, email: true, role: true, department: true, isActive: true, inviteTokenHash: true, lastLoginAt: true, failedAttempts: true, totpEnabled: true } });
    return records.map((r) => ({ name: r.name, email: r.email, role: r.role, department: r.department, status: r.inviteTokenHash ? 'PENDING' : r.isActive ? 'ACTIVE' : 'DEACTIVATED', lastLoginAt: r.lastLoginAt, failedAttempts: r.failedAttempts, twoFactorEnabled: r.totpEnabled }));
  }
  const records = await prisma.auditLog.findMany({ take: 10_000, orderBy: { createdAt: 'desc' }, select: { createdAt: true, action: true, targetType: true, targetId: true, user: { select: { name: true } } } });
  return records.map((r) => ({ timestamp: r.createdAt, user: r.user.name, action: r.action, entityType: r.targetType, targetId: r.targetId }));
}

function matches(value: unknown, operator: typeof operators[number], expected: string | number | boolean): boolean {
  if (operator === 'contains') return String(value ?? '').toLocaleLowerCase().includes(String(expected).toLocaleLowerCase());
  if (operator === 'equals') return String(value ?? '').toLocaleLowerCase() === String(expected).toLocaleLowerCase();
  if (operator === 'not-equals') return String(value ?? '').toLocaleLowerCase() !== String(expected).toLocaleLowerCase();
  const actual = typeof value === 'object' && value !== null && value instanceof Date ? value.getTime() : Number(value);
  const target = typeof expected === 'number' ? expected : Date.parse(String(expected));
  if (!Number.isFinite(actual) || !Number.isFinite(target)) return false;
  if (operator === 'greater-than' || operator === 'after') return actual > target;
  return actual < target;
}

async function runConfig(config: z.infer<typeof configSchema>) {
  assertConfigFields(config);
  let rows = await loadRows(config.source);
  rows = rows.filter((row) => config.filters.every((filter) => matches(row[filter.field], filter.operator, filter.value)));
  if (config.sortBy) {
    const direction = config.sortDirection === 'asc' ? 1 : -1;
    rows.sort((a, b) => String(a[config.sortBy!] ?? '').localeCompare(String(b[config.sortBy!] ?? ''), undefined, { numeric: true }) * direction);
  }
  const groups = config.groupBy
    ? [...rows.reduce((map, row) => map.set(String(row[config.groupBy!] ?? 'Unassigned'), (map.get(String(row[config.groupBy!] ?? 'Unassigned')) ?? 0) + 1), new Map<string, number>())].map(([value, count]) => ({ value, count }))
    : undefined;
  return { total: rows.length, columns: config.columns, groups, rows: rows.slice(0, 1000).map((row) => Object.fromEntries(config.columns.map((column) => [column, row[column] instanceof Date ? row[column]!.toISOString() : row[column]]))) };
}

async function getReport(id: string, userId: string, role: string, manage = false) {
  const report = await prisma.savedReport.findUnique({ where: { id }, include: { shares: true, schedule: true } });
  if (!report) throw new NotFoundError('Saved report not found');
  const share = report.shares.find((item) => item.userId === userId || item.role === role);
  const owner = report.createdById === userId || role === 'SUPER_ADMIN';
  if (!owner && (!share || (manage && share.permission !== 'MANAGE'))) throw new ForbiddenError('You do not have access to this report');
  return report;
}

router.get('/api/reports/custom/fields', requireRole('MANAGER'), (_req: Request, res: Response) => res.json({ sources: Object.entries(fields).map(([source, columns]) => ({ source, columns })) }));
router.post('/api/reports/custom/preview', requireRole('MANAGER'), async (req: Request, res: Response) => res.json(await runConfig(parse(configSchema, req.body))));

router.get('/api/reports/custom', async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const role = req.user!.role as string;
  const reports = await prisma.savedReport.findMany({
    where: role === 'SUPER_ADMIN' ? {} : { OR: [{ createdById: userId }, { shares: { some: { OR: [{ userId }, { role: role as never }] } } }] },
    include: { createdBy: { select: { id: true, name: true } }, schedule: true, _count: { select: { shares: true } } },
    orderBy: { updatedAt: 'desc' },
  });
  res.json({ reports });
});

router.post('/api/reports/custom', requireRole('MANAGER'), async (req: Request, res: Response) => {
  const body = parse(saveSchema, req.body);
  assertConfigFields(body);
  const report = await prisma.savedReport.create({ data: { name: body.name, description: body.description, source: body.source, config: body, createdById: req.user!.id } });
  res.status(201).json({ report });
});

router.get('/api/reports/custom/:id', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string);
  res.json({ report });
});

router.patch('/api/reports/custom/:id', async (req: Request, res: Response) => {
  const existing = await getReport(req.params.id as string, req.user!.id, req.user!.role as string, true);
  const body = parse(saveSchema.partial(), req.body);
  const config = { ...(existing.config as object), ...body };
  const parsed = parse(configSchema, config);
  assertConfigFields(parsed);
  const report = await prisma.savedReport.update({ where: { id: existing.id }, data: { name: body.name, description: body.description, source: parsed.source, config: parsed } });
  res.json({ report });
});

router.delete('/api/reports/custom/:id', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string, true);
  await prisma.savedReport.delete({ where: { id: report.id } });
  res.status(204).end();
});

router.post('/api/reports/custom/:id/run', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string);
  const result = await runConfig(parse(configSchema, report.config));
  await prisma.savedReport.update({ where: { id: report.id }, data: { lastRunAt: new Date() } });
  res.json({ reportId: report.id, generatedAt: new Date(), ...result });
});

router.post('/api/reports/custom/:id/shares', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string, true);
  const body = parse(shareSchema, req.body);
  const share = await prisma.savedReportShare.create({ data: { reportId: report.id, userId: body.userId, role: body.role, permission: body.permission } });
  res.status(201).json({ share });
});

router.delete('/api/reports/custom/:id/shares/:shareId', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string, true);
  const result = await prisma.savedReportShare.deleteMany({ where: { id: req.params.shareId as string, reportId: report.id } });
  if (!result.count) throw new NotFoundError('Report share not found');
  res.status(204).end();
});

router.put('/api/reports/custom/:id/schedule', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string, true);
  const body = parse(scheduleSchema, req.body);
  if (body.frequency === 'WEEKLY' && body.dayOfWeek === undefined) throw new ValidationError('dayOfWeek is required for weekly schedules');
  if (body.frequency === 'MONTHLY' && body.dayOfMonth === undefined) throw new ValidationError('dayOfMonth is required for monthly schedules');
  const nextRunAt = body.enabled ? calculateNextScheduleRun(body, new Date()) : null;
  const schedule = await prisma.scheduledReport.upsert({
    where: { reportId: report.id },
    create: { reportId: report.id, ...body, nextRunAt },
    update: { ...body, nextRunAt },
  });
  res.json({ schedule });
});

router.delete('/api/reports/custom/:id/schedule', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string, true);
  const result = await prisma.scheduledReport.deleteMany({ where: { reportId: report.id } });
  if (!result.count) throw new NotFoundError('Report schedule not found');
  res.status(204).end();
});

router.get('/api/reports/schedules', async (req: Request, res: Response) => {
  const schedules = await prisma.scheduledReport.findMany({ where: { report: { createdById: req.user!.id } }, include: { report: { select: { id: true, name: true } } }, orderBy: { nextRunAt: 'asc' } });
  res.json({ schedules });
});

router.get('/api/reports/custom/:id/export', async (req: Request, res: Response) => {
  const report = await getReport(req.params.id as string, req.user!.id, req.user!.role as string);
  const config = parse(configSchema, report.config);
  const format = parse(exportFormatSchema, req.query.format);
  const file = await renderSavedReportFile(report.id, report.name, config, format);
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.send(file.content);
});

export async function renderSavedReportFile(reportId: string, name: string, rawConfig: unknown, format: 'pdf' | 'csv') {
  const config = parse(configSchema, rawConfig);
  const result = await runConfig(config);
  const headers = config.columns;
  const rows = result.rows.map((row) => headers.map((header) => String(row[header] ?? '')));
  const safeName = name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'report';
  const content = format === 'pdf'
    ? await renderTablePdf(name, headers, rows)
    : [headers.join(','), ...rows.map((row) => row.map(csvEscape).join(','))].join('\n');
  return {
    reportId,
    filename: `${safeName}.${format}`,
    contentType: format === 'pdf' ? 'application/pdf' : 'text/csv',
    content: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
  };
}

export { router as reportsCustomRoutes };