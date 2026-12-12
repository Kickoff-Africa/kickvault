import { Router, type Request, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import { normalizeAction } from '../../lib/audit-actions.js';
import { decrypt } from '../../lib/crypto.js';
import { parse } from '../../lib/validate.js';
import { computeFinancials } from '../assets/assets.financials.js';
import { reportsAnalyticsRoutes } from './reports.analytics.routes.js';
import { reportsCustomRoutes } from './reports.custom.routes.js';

const router = Router();
router.use(reportsAnalyticsRoutes);
router.use(reportsCustomRoutes);

const CREDENTIAL_TYPES = ['LOGIN', 'API_KEY', 'SSH_KEY', 'SOFTWARE_LICENSE', 'TOKEN', 'CERTIFICATE', 'OTHER'] as const;
const STRENGTH_BANDS = ['WEAK', 'FAIR', 'GOOD', 'STRONG'] as const;
const EXPIRY_BUCKETS = [
  { value: 'expired', label: 'Expired' },
  { value: '7d', label: 'Expiring in 7 days' },
  { value: '30d', label: 'Expiring in 30 days' },
  { value: 'no-expiry', label: 'No expiry set' },
] as const;
const weakSecretsQuerySchema = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(50) });
const expiryQuerySchema = z.object({
  bucket: z.enum(['expired', '7d', '30d', 'no-expiry']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(3),
});
const valuationQuerySchema = z.object({ months: z.coerce.number().int().min(1).max(24).default(12) });

type StrengthBand = typeof STRENGTH_BANDS[number];
type ExpiryBucket = typeof EXPIRY_BUCKETS[number]['value'];
type RatedCredential = {
  id: string;
  friendlyName: string;
  credType: string;
  systemHost: string | null;
  username: string | null;
  expiresAt: Date | null;
  updatedAt: Date;
  strength: StrengthBand;
};

function rateSecretStrength(secret: string): StrengthBand {
  const classes = [/[a-z]/.test(secret), /[A-Z]/.test(secret), /\d/.test(secret), /[^A-Za-z0-9]/.test(secret)].filter(Boolean).length;
  if (secret.length < 8 || classes < 2) return 'WEAK';
  if (secret.length < 12 || classes < 3) return 'FAIR';
  if (secret.length < 16) return 'GOOD';
  return 'STRONG';
}

function reportPercent(count: number, total: number): number {
  return total ? Math.round((count / total) * 1000) / 10 : 0;
}

async function loadRatedCredentials(): Promise<RatedCredential[]> {
  const credentials = await prisma.credential.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      friendlyName: true,
      credType: true,
      systemHost: true,
      username: true,
      expiresAt: true,
      updatedAt: true,
      encryptedValue: true,
      iv: true,
      authTag: true,
      keyVersion: true,
    },
  });
  return credentials.map(({ encryptedValue, iv, authTag, keyVersion, ...credential }) => ({
    ...credential,
    strength: rateSecretStrength(decrypt({ encryptedValue, iv, authTag, keyVersion })),
  }));
}

function publicCredential(credential: RatedCredential) {
  return {
    id: credential.id,
    friendlyName: credential.friendlyName,
    systemHost: credential.systemHost,
    username: credential.username,
    credType: credential.credType,
    expiresAt: credential.expiresAt,
    updatedAt: credential.updatedAt,
  };
}

function getExpiryBucket(expiresAt: Date | null, now: Date): ExpiryBucket | null {
  if (!expiresAt) return 'no-expiry';
  if (expiresAt < now) return 'expired';
  if (expiresAt.getTime() <= now.getTime() + 7 * 86_400_000) return '7d';
  if (expiresAt.getTime() <= now.getTime() + 30 * 86_400_000) return '30d';
  return null;
}

function credentialsByExpiryBucket(credentials: RatedCredential[], now: Date) {
  const groups = new Map<ExpiryBucket, RatedCredential[]>(EXPIRY_BUCKETS.map(({ value }) => [value, []]));
  for (const credential of credentials) {
    const bucket = getExpiryBucket(credential.expiresAt, now);
    if (bucket) groups.get(bucket)!.push(credential);
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => {
      if (!a.expiresAt) return b.expiresAt ? 1 : a.friendlyName.localeCompare(b.friendlyName);
      if (!b.expiresAt) return -1;
      return a.expiresAt.getTime() - b.expiresAt.getTime();
    });
  }
  return groups;
}

router.get('/api/reports/credentials/health', authenticate, requireRole('MANAGER'), async (_req: Request, res: Response) => {
  const now = new Date();
  const rated = await loadRatedCredentials();
  const total = rated.length;
  const byType = CREDENTIAL_TYPES.map((value) => {
    const count = rated.filter((credential) => credential.credType === value).length;
    return { value, count, percentage: reportPercent(count, total) };
  });

  const hostCounts = new Map<string, { systemHost: string; count: number }>();
  for (const credential of rated) {
    const systemHost = credential.systemHost?.trim() || 'Unspecified';
    const key = systemHost.toLocaleLowerCase();
    const existing = hostCounts.get(key);
    if (existing) existing.count++;
    else hostCounts.set(key, { systemHost, count: 1 });
  }
  const sortedHosts = [...hostCounts.values()].sort((a, b) => b.count - a.count || a.systemHost.localeCompare(b.systemHost));
  const bySystemHost = sortedHosts.slice(0, 6).map((host) => ({
    ...host,
    percentage: reportPercent(host.count, total),
  }));
  const remainingHosts = sortedHosts.slice(6);
  if (remainingHosts.length) {
    const count = remainingHosts.reduce((sum, host) => sum + host.count, 0);
    bySystemHost.push({ systemHost: 'Other hosts', count, percentage: reportPercent(count, total) });
  }

  const byStrength = STRENGTH_BANDS.map((value) => {
    const count = rated.filter((credential) => credential.strength === value).length;
    return { value, count, percentage: reportPercent(count, total) };
  });
  const expiryGroups = credentialsByExpiryBucket(rated, now);
  const expiryTimeline = EXPIRY_BUCKETS.map(({ value, label }) => {
    const rows = expiryGroups.get(value)!;
    return {
      value,
      label,
      count: rows.length,
      preview: rows.slice(0, 3).map(({ id, friendlyName, systemHost, credType, expiresAt }) => ({ id, friendlyName, systemHost, credType, expiresAt })),
    };
  });

  res.json({
    generatedAt: now,
    total,
    byType,
    bySystemHost,
    passwordHealth: { scoringMethod: 'length-and-character-diversity heuristic', byStrength },
    expiryTimeline,
  });
});

router.get('/api/reports/credentials/weak-secrets', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { page, limit } = parse(weakSecretsQuerySchema, req.query);
  const weak = (await loadRatedCredentials()).filter((credential) => credential.strength === 'WEAK');
  const start = (page - 1) * limit;
  res.json({
    total: weak.length,
    page,
    limit,
    credentials: weak.slice(start, start + limit).map((credential) => ({ ...publicCredential(credential), strength: credential.strength })),
  });
});

router.get('/api/reports/credentials/expiry-timeline', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { bucket, page, limit } = parse(expiryQuerySchema, req.query);
  const now = new Date();
  const groups = credentialsByExpiryBucket(await loadRatedCredentials(), now);
  if (!bucket) {
    res.json({
      generatedAt: now,
      buckets: EXPIRY_BUCKETS.map(({ value, label }) => {
        const rows = groups.get(value)!;
        return { value, label, count: rows.length, preview: rows.slice(0, 3).map(publicCredential) };
      }),
    });
    return;
  }
  const rows = groups.get(bucket)!;
  const start = (page - 1) * limit;
  res.json({ generatedAt: now, bucket, total: rows.length, page, limit, credentials: rows.slice(start, start + limit).map(publicCredential) });
});

router.get('/api/reports/assets/valuation', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { months } = parse(valuationQuerySchema, req.query);
  const now = new Date();
  const assets = await prisma.asset.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      assetId: true,
      name: true,
      status: true,
      purchaseCost: true,
      purchaseDate: true,
      usefulLifeYears: true,
      category: { select: { name: true } },
      department: { select: { name: true } },
      createdBy: { select: { name: true } },
    },
  });
  const financialRows = assets.map((asset) => {
    const purchaseCost = asset.purchaseCost === null ? null : Number(asset.purchaseCost);
    const financials = computeFinancials({ purchaseCost, purchaseDate: asset.purchaseDate, usefulLifeYears: asset.usefulLifeYears }, now);
    const missingFields = [
      ...(purchaseCost === null ? ['purchaseCost'] : []),
      ...(!asset.purchaseDate ? ['purchaseDate'] : []),
      ...(asset.usefulLifeYears === null ? ['usefulLifeYears'] : []),
    ];
    return { asset, financials, missingFields };
  });
  const complete = financialRows.filter((row) => row.missingFields.length === 0);
  const totalDeclaredValue = complete.reduce((sum, row) => sum + (row.financials.purchaseCost ?? 0), 0);
  const totalCurrentBookValue = complete.reduce((sum, row) => sum + (row.financials.currentBookValue ?? 0), 0);
  const accumulatedDepreciation = totalDeclaredValue - totalCurrentBookValue;

  function groupFinancials(key: (row: typeof complete[number]) => string) {
    const groups = new Map<string, { assetCount: number; declaredValue: number; bookValue: number }>();
    for (const row of complete) {
      const name = key(row);
      const group = groups.get(name) ?? { assetCount: 0, declaredValue: 0, bookValue: 0 };
      group.assetCount++;
      group.declaredValue += row.financials.purchaseCost ?? 0;
      group.bookValue += row.financials.currentBookValue ?? 0;
      groups.set(name, group);
    }
    return [...groups.entries()].map(([name, group]) => ({
      name,
      ...group,
      accumulatedDepreciation: group.declaredValue - group.bookValue,
    })).sort((a, b) => b.bookValue - a.bookValue);
  }

  const projectedBookValue = Array.from({ length: months }, (_, index) => {
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + index, 1));
    const value = complete.reduce((sum, row) => {
      const projected = computeFinancials({
        purchaseCost: row.financials.purchaseCost,
        purchaseDate: row.asset.purchaseDate,
        usefulLifeYears: row.asset.usefulLifeYears,
      }, monthStart).currentBookValue ?? 0;
      return sum + projected;
    }, 0);
    return { month: monthStart.toISOString().slice(0, 7), bookValue: Math.round(value * 100) / 100 };
  });

  res.json({
    generatedAt: now,
    coverage: { totalAssets: assets.length, completeFinancialDataAssets: complete.length, incompleteFinancialDataAssets: assets.length - complete.length },
    totals: {
      declaredValue: Math.round(totalDeclaredValue * 100) / 100,
      currentBookValue: Math.round(totalCurrentBookValue * 100) / 100,
      accumulatedDepreciation: Math.round(accumulatedDepreciation * 100) / 100,
    },
    byCategory: groupFinancials((row) => row.asset.category.name),
    byDepartment: groupFinancials((row) => row.asset.department?.name ?? 'Unassigned'),
    projectedBookValue,
    incompleteFinancialData: financialRows.filter((row) => row.missingFields.length > 0).map(({ asset, missingFields }) => ({
      id: asset.id,
      assetId: asset.assetId,
      name: asset.name,
      category: asset.category.name,
      status: asset.status,
      owner: asset.createdBy.name,
      missingFields,
    })),
  });
});

/**
 * Organisation-wide overview for the Reports screen: asset mix, financial position,
 * credential hygiene, request backlog and the last 30 days of audit activity.
 */
router.get('/api/reports/overview', authenticate, requireRole('MANAGER'), async (_req: Request, res: Response) => {
  const now = new Date();
  const in30 = new Date(now.getTime() + 30 * 86_400_000);
  const since30 = new Date(now.getTime() - 30 * 86_400_000);
  const liveAssets: Prisma.AssetWhereInput = { deletedAt: null };
  const liveCreds: Prisma.CredentialWhereInput = { deletedAt: null };
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00.000Z');

  const [
    totalAssets, byCategory, byStatus, byDepartment, byInsurance, costAgg, depreciable,
    warrantyExpiring, warrantyExpired, recoveryPending,
    totalCreds, byType, credsExpiring, credsExpired,
    requestsByStatus, activeCheckouts, overdueCheckouts,
    activity, topUsers,
  ] = await Promise.all([
    prisma.asset.count({ where: liveAssets }),
    prisma.asset.groupBy({ by: ['categoryId'], where: liveAssets, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['status'], where: liveAssets, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['departmentId'], where: liveAssets, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['insuranceStatus'], where: liveAssets, _count: { _all: true } }),
    prisma.asset.aggregate({ where: liveAssets, _sum: { purchaseCost: true } }),
    prisma.asset.findMany({
      where: { ...liveAssets, purchaseCost: { not: null }, purchaseDate: { not: null }, usefulLifeYears: { not: null } },
      select: { purchaseCost: true, purchaseDate: true, usefulLifeYears: true },
    }),
    prisma.asset.count({ where: { ...liveAssets, warrantyExpiry: { gte: now, lte: in30 } } }),
    prisma.asset.count({ where: { ...liveAssets, warrantyExpiry: { lt: now } } }),
    prisma.asset.count({ where: { ...liveAssets, recoveryRequestedAt: { not: null } } }),
    prisma.credential.count({ where: liveCreds }),
    prisma.credential.groupBy({ by: ['credType'], where: liveCreds, _count: { _all: true } }),
    prisma.credential.count({ where: { ...liveCreds, expiresAt: { gte: now, lte: in30 } } }),
    prisma.credential.count({ where: { ...liveCreds, expiresAt: { lt: now } } }),
    prisma.accessRequest.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.assetCheckout.count({ where: { returnedAt: null } }),
    prisma.assetCheckout.count({ where: { returnedAt: null, dueDate: { lt: today } } }),
    prisma.auditLog.groupBy({ by: ['action'], where: { createdAt: { gte: since30 } }, _count: { _all: true } }),
    prisma.auditLog.groupBy({ by: ['userId'], where: { createdAt: { gte: since30 } }, _count: { _all: true }, orderBy: { _count: { userId: 'desc' } }, take: 5 }),
  ]);

  const [categories, departments, users] = await Promise.all([
    prisma.category.findMany({ select: { id: true, name: true } }),
    prisma.department.findMany({ select: { id: true, name: true } }),
    prisma.user.findMany({ where: { id: { in: topUsers.map((t) => t.userId) } }, select: { id: true, name: true } }),
  ]);

  const bookValue = depreciable.reduce(
    (sum, a) =>
      sum +
      (computeFinancials({ purchaseCost: Number(a.purchaseCost), purchaseDate: a.purchaseDate, usefulLifeYears: a.usefulLifeYears }, now).currentBookValue ?? 0),
    0,
  );

  const actionCounts = new Map<string, number>();
  for (const a of activity) actionCounts.set(normalizeAction(a.action), (actionCounts.get(normalizeAction(a.action)) ?? 0) + a._count._all);

  res.json({
    generatedAt: now,
    assets: {
      total: totalAssets,
      byCategory: byCategory.map((r) => ({ name: categories.find((c) => c.id === r.categoryId)?.name ?? 'Unknown', count: r._count._all })),
      byStatus: byStatus.map((r) => ({ value: r.status, count: r._count._all })),
      byDepartment: byDepartment.map((r) => ({ name: departments.find((d) => d.id === r.departmentId)?.name ?? 'Unassigned', count: r._count._all })),
      byInsurance: byInsurance.map((r) => ({ value: r.insuranceStatus ?? 'UNSPECIFIED', count: r._count._all })),
      totalPurchaseCost: Number(costAgg._sum.purchaseCost ?? 0),
      totalBookValue: Math.round(bookValue * 100) / 100,
      warrantyExpiringIn30Days: warrantyExpiring,
      warrantyExpired,
      pendingRecovery: recoveryPending,
      activeCheckouts,
      overdueCheckouts,
    },
    credentials: {
      total: totalCreds,
      byType: byType.map((r) => ({ value: r.credType, count: r._count._all })),
      expiringIn30Days: credsExpiring,
      expired: credsExpired,
    },
    requests: requestsByStatus.map((r) => ({ status: r.status, count: r._count._all })),
    activity: {
      last30Days: [...actionCounts.entries()].map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count),
      topUsers: topUsers.map((t) => ({ userId: t.userId, name: users.find((u) => u.id === t.userId)?.name ?? null, count: t._count._all })),
    },
  });
});

export { router as reportsRoutes };
