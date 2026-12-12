import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import { parse } from '../../lib/validate.js';
import { normalizeAction } from '../../lib/audit-actions.js';
import { ValidationError } from '../../lib/errors.js';

const router = Router();
const pageSchema = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(50) });
const periodSchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
const utilizationQuerySchema = z.object({ idleDays: z.coerce.number().int().min(1).max(365).default(30) });

function getPeriod(query: unknown) {
  const parsed = parse(periodSchema, query);
  const to = parsed.to ?? new Date();
  const from = parsed.from ?? new Date(to.getTime() - parsed.days * 86_400_000);
  if (from > to) throw new ValidationError('from must be earlier than or equal to to');
  return { from, to };
}

router.get('/api/reports/assets/inventory', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { page, limit } = parse(pageSchema, req.query);
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const department = typeof req.query.department === 'string' ? req.query.department : undefined;
  const from = typeof req.query.createdAfter === 'string' ? new Date(req.query.createdAfter) : undefined;
  const to = typeof req.query.createdBefore === 'string' ? new Date(req.query.createdBefore) : undefined;
  const where = {
    deletedAt: null,
    ...(search && { OR: [{ name: { contains: search, mode: 'insensitive' as const } }, { assetId: { contains: search, mode: 'insensitive' as const } }] }),
    ...(category && { category: { is: { name: { equals: category, mode: 'insensitive' as const } } } }),
    ...(status && { status: status.toUpperCase() as never }),
    ...(department && { department: { is: { name: { equals: department, mode: 'insensitive' as const } } } }),
    ...((from || to) && { createdAt: { ...(from && { gte: from }), ...(to && { lte: to }) } }),
  };
  const [total, assets, byStatus, byCategory] = await Promise.all([
    prisma.asset.count({ where }),
    prisma.asset.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true, assetId: true, name: true, status: true, location: true, purchaseCost: true, createdAt: true,
        category: { select: { name: true } }, department: { select: { name: true } }, assignee: { select: { id: true, name: true } },
      },
    }),
    prisma.asset.groupBy({ by: ['status'], where: { deletedAt: null }, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['categoryId'], where: { deletedAt: null }, _count: { _all: true } }),
  ]);
  const categories = await prisma.category.findMany({ select: { id: true, name: true } });
  res.json({
    total,
    page,
    limit,
    facets: {
      byStatus: byStatus.map((row) => ({ value: row.status, count: row._count._all })),
      byCategory: byCategory.map((row) => ({ name: categories.find((item) => item.id === row.categoryId)?.name ?? 'Unknown', count: row._count._all })),
    },
    assets: assets.map((asset) => ({ ...asset, purchaseCost: asset.purchaseCost === null ? null : Number(asset.purchaseCost), category: asset.category.name, department: asset.department?.name ?? null })),
  });
});

router.get('/api/reports/credentials/activity', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { from, to } = getPeriod(req.query);
  const events = await prisma.auditLog.findMany({
    where: { targetType: 'CREDENTIAL', action: { in: ['REVEAL', 'COPY'] }, createdAt: { gte: from, lte: to } },
    orderBy: { createdAt: 'asc' },
    take: 20_000,
    select: { action: true, targetId: true, userId: true, createdAt: true },
  });
  const trend = new Map<string, { reveal: number; copy: number }>();
  const credentialCounts = new Map<string, { reveal: number; copy: number }>();
  const userCounts = new Map<string, { reveal: number; copy: number }>();
  for (const event of events) {
    const day = event.createdAt.toISOString().slice(0, 10);
    const action = normalizeAction(event.action) === 'COPY' ? 'copy' : 'reveal';
    const dayCount = trend.get(day) ?? { reveal: 0, copy: 0 };
    dayCount[action]++;
    trend.set(day, dayCount);
    if (event.targetId) {
      const count = credentialCounts.get(event.targetId) ?? { reveal: 0, copy: 0 };
      count[action]++;
      credentialCounts.set(event.targetId, count);
    }
    const userCount = userCounts.get(event.userId) ?? { reveal: 0, copy: 0 };
    userCount[action]++;
    userCounts.set(event.userId, userCount);
  }
  const credentialIds = [...credentialCounts.keys()];
  const userIds = [...userCounts.keys()];
  const [credentials, users] = await Promise.all([
    prisma.credential.findMany({ where: { id: { in: credentialIds } }, select: { id: true, friendlyName: true, credType: true, systemHost: true } }),
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, department: true } }),
  ]);
  const credentialById = new Map(credentials.map((item) => [item.id, item]));
  const userById = new Map(users.map((item) => [item.id, item]));
  const rank = (counts: Map<string, { reveal: number; copy: number }>) => [...counts.entries()]
    .map(([id, count]) => ({ id, ...count, total: count.reveal + count.copy }))
    .sort((a, b) => b.total - a.total);
  res.json({
    period: { from, to },
    totals: { reveal: events.filter((event) => normalizeAction(event.action) === 'REVEAL').length, copy: events.filter((event) => normalizeAction(event.action) === 'COPY').length },
    eventsByDay: [...trend.entries()].map(([date, counts]) => ({ date, ...counts })).sort((a, b) => a.date.localeCompare(b.date)),
    mostRevealedCredentials: rank(credentialCounts).slice(0, 10).map((item) => ({ ...credentialById.get(item.id), ...item })),
    mostActiveUsers: rank(userCounts).slice(0, 10).map((item) => ({ ...userById.get(item.id), ...item })),
  });
});

router.get('/api/reports/assets/checkouts', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { from, to } = getPeriod(req.query);
  const checkouts = await prisma.assetCheckout.findMany({
    where: { checkedOutAt: { gte: from, lte: to } },
    include: { asset: { select: { id: true, assetId: true, name: true } } },
    orderBy: { checkedOutAt: 'desc' },
    take: 20_000,
  });
  const weekCounts = new Map<string, number>();
  const assetCounts = new Map<string, { asset: typeof checkouts[number]['asset']; count: number }>();
  for (const checkout of checkouts) {
    const date = new Date(Date.UTC(checkout.checkedOutAt.getUTCFullYear(), checkout.checkedOutAt.getUTCMonth(), checkout.checkedOutAt.getUTCDate()));
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const week = date.toISOString().slice(0, 10);
    weekCounts.set(week, (weekCounts.get(week) ?? 0) + 1);
    const existing = assetCounts.get(checkout.assetId) ?? { asset: checkout.asset, count: 0 };
    existing.count++;
    assetCounts.set(checkout.assetId, existing);
  }
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  const overdue = await prisma.assetCheckout.findMany({
    where: { returnedAt: null, dueDate: { lt: today } },
    include: { asset: { select: { id: true, assetId: true, name: true } } },
    orderBy: { dueDate: 'asc' },
  });
  const assigneeIds = [...new Set(overdue.map((item) => item.assigneeId))];
  const assignees = await prisma.user.findMany({ where: { id: { in: assigneeIds } }, select: { id: true, name: true } });
  const assigneeById = new Map(assignees.map((item) => [item.id, item.name]));
  res.json({
    period: { from, to },
    totalCheckouts: checkouts.length,
    checkoutFrequency: [...weekCounts.entries()].map(([weekOf, count]) => ({ weekOf, count })).sort((a, b) => a.weekOf.localeCompare(b.weekOf)),
    mostCheckedOutAssets: [...assetCounts.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    overdueCheckouts: overdue.map((item) => ({
      asset: item.asset,
      assignee: { id: item.assigneeId, name: assigneeById.get(item.assigneeId) ?? null },
      checkedOutAt: item.checkedOutAt,
      dueDate: item.dueDate,
      daysOverdue: Math.floor((today.getTime() - item.dueDate.getTime()) / 86_400_000),
    })),
  });
});

router.get('/api/reports/assets/utilization', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { idleDays } = parse(utilizationQuerySchema, req.query);
  const now = new Date();
  const cutoff = new Date(now.getTime() - idleDays * 86_400_000);
  const [assets, history] = await Promise.all([
    prisma.asset.findMany({
      where: { deletedAt: null },
      select: { id: true, assetId: true, name: true, status: true, location: true, assigneeId: true, assignee: { select: { id: true, name: true } } },
    }),
    prisma.assetStatusHistory.findMany({ select: { assetId: true, status: true, enteredAt: true, exitedAt: true }, orderBy: { enteredAt: 'asc' } }),
  ]);
  const durationByStatus = new Map<string, { totalDays: number; intervals: number }>();
  const currentHistory = new Map<string, typeof history[number]>();
  for (const interval of history) {
    const end = interval.exitedAt ?? now;
    const days = Math.max(0, (end.getTime() - interval.enteredAt.getTime()) / 86_400_000);
    const total = durationByStatus.get(interval.status) ?? { totalDays: 0, intervals: 0 };
    total.totalDays += days;
    total.intervals++;
    durationByStatus.set(interval.status, total);
    if (!interval.exitedAt) currentHistory.set(interval.assetId, interval);
  }
  const statuses = ['ACTIVE', 'MAINTENANCE', 'LOST', 'RETIRED', 'DISPOSED'];
  const byStatus = statuses.map((status) => ({ status, count: assets.filter((asset) => asset.status === status).length }));
  const averageTimeInStatus = statuses.map((status) => {
    const total = durationByStatus.get(status);
    return { status, averageDays: total?.intervals ? Math.round((total.totalDays / total.intervals) * 10) / 10 : null, intervals: total?.intervals ?? 0, terminal: status === 'RETIRED' || status === 'DISPOSED' };
  });
  const longRunning = assets.flatMap((asset) => {
    const enteredAt = currentHistory.get(asset.id)?.enteredAt;
    if (!enteredAt || enteredAt > cutoff) return [];
    const reason = asset.status === 'MAINTENANCE' ? 'MAINTENANCE' : !asset.assigneeId && asset.status === 'ACTIVE' ? 'UNASSIGNED' : null;
    if (!reason) return [];
    return [{
      id: asset.id,
      assetId: asset.assetId,
      name: asset.name,
      status: asset.status,
      reason,
      since: enteredAt,
      days: Math.floor((now.getTime() - enteredAt.getTime()) / 86_400_000),
      location: asset.location,
      assignee: asset.assignee,
    }];
  }).sort((a, b) => b.days - a.days);
  const historyAvailableFrom = history[0]?.enteredAt ?? null;
  res.json({ generatedAt: now, idleDays, historyAvailableFrom, byStatus, averageTimeInStatus, longRunning });
});

router.get('/api/reports/users/activity', authenticate, requireRole('MANAGER'), async (_req: Request, res: Response) => {
  const now = new Date();
  const monthAgo = new Date(now.getTime() - 30 * 86_400_000);
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const [users, events, recentFailures] = await Promise.all([
    prisma.user.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, email: true, role: true, department: true, isActive: true, inviteTokenHash: true, lastLoginAt: true, failedAttempts: true, totpEnabled: true },
      orderBy: { lastLoginAt: 'desc' },
    }),
    prisma.loginEvent.findMany({ where: { createdAt: { gte: monthAgo } }, select: { userId: true, success: true } }),
    prisma.loginEvent.findMany({
      where: { createdAt: { gte: hourAgo }, success: false },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  const counts = new Map<string, { successful: number; failed: number }>();
  for (const event of events) {
    const count = counts.get(event.userId) ?? { successful: 0, failed: 0 };
    if (event.success) count.successful++;
    else count.failed++;
    counts.set(event.userId, count);
  }
  const failedByUser = new Map<string, typeof recentFailures[number]['user']>();
  const failures = new Map<string, number>();
  for (const event of recentFailures) {
    failedByUser.set(event.userId, event.user);
    failures.set(event.userId, (failures.get(event.userId) ?? 0) + 1);
  }
  res.json({
    generatedAt: now,
    suspiciousActivity: [...failures.entries()].filter(([, count]) => count >= 5).map(([id, count]) => ({ user: failedByUser.get(id), failedAttempts: count, windowMinutes: 60 })),
    users: users.map(({ inviteTokenHash, ...user }) => ({ ...user, loginCounts30d: counts.get(user.id) ?? { successful: 0, failed: 0 }, status: inviteTokenHash ? 'PENDING' : user.isActive ? 'ACTIVE' : 'DEACTIVATED' })),
  });
});

router.get('/api/reports/access-sharing', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const threshold = Math.min(100, Math.max(1, Number(req.query.threshold) || 5));
  const userId = typeof req.query.userId === 'string' ? req.query.userId : undefined;
  const [credentials, assets] = await Promise.all([
    prisma.credential.findMany({
      where: { deletedAt: null },
      select: {
        id: true, friendlyName: true, systemHost: true, createdById: true,
        createdBy: { select: { id: true, name: true } },
        credentialAccess: { select: { userId: true, permission: true, user: { select: { id: true, name: true } } } },
        teamCredentials: {
          select: {
            permission: true,
            team: {
              select: {
                name: true,
                members: { select: { userId: true, user: { select: { id: true, name: true } } } },
              },
            },
          },
        },
      },
    }),
    prisma.asset.findMany({
      where: { deletedAt: null },
      select: {
        id: true, name: true, assetId: true, location: true, createdById: true,
        createdBy: { select: { id: true, name: true } },
        assetAccess: { select: { userId: true, permission: true, user: { select: { id: true, name: true } } } },
        teamAssets: {
          select: {
            permission: true,
            team: {
              select: {
                name: true,
                members: { select: { userId: true, user: { select: { id: true, name: true } } } },
              },
            },
          },
        },
      },
    }),
  ]);
  const credentialRows = credentials.map((credential) => {
    const shared = new Map<string, { id: string; name: string; via: string; permission: string }>();
    for (const grant of credential.credentialAccess) if (grant.userId !== credential.createdById) shared.set(grant.userId, { id: grant.userId, name: grant.user.name, via: 'DIRECT', permission: grant.permission });
    for (const teamGrant of credential.teamCredentials) for (const member of teamGrant.team.members) {
      if (member.userId !== credential.createdById && !shared.has(member.userId)) shared.set(member.userId, { id: member.userId, name: member.user.name, via: teamGrant.team.name, permission: teamGrant.permission });
    }
    return { id: credential.id, name: credential.friendlyName, systemHost: credential.systemHost, owner: credential.createdBy, sharedWith: [...shared.values()], sharedUserCount: shared.size };
  });
  const assetRows = assets.map((asset) => {
    const shared = new Map<string, { id: string; name: string; via: string; permission: string }>();
    for (const grant of asset.assetAccess) if (grant.userId !== asset.createdById) shared.set(grant.userId, { id: grant.userId, name: grant.user.name, via: 'DIRECT', permission: grant.permission });
    for (const teamGrant of asset.teamAssets) for (const member of teamGrant.team.members) {
      if (member.userId !== asset.createdById && !shared.has(member.userId)) shared.set(member.userId, { id: member.userId, name: member.user.name, via: teamGrant.team.name, permission: teamGrant.permission });
    }
    return { id: asset.id, name: asset.name, assetId: asset.assetId, systemHost: asset.location, owner: asset.createdBy, sharedWith: [...shared.values()], sharedUserCount: shared.size };
  });
  const filtered = (rows: typeof credentialRows) => userId ? rows.filter((row) => row.sharedWith.some((user) => user.id === userId)) : rows;
  res.json({
    threshold,
    overSharedCredentials: credentialRows.filter((row) => row.sharedUserCount > threshold),
    credentials: filtered(credentialRows),
    assets: filtered(assetRows),
  });
});

router.get('/api/reports/roles-teams', authenticate, requireRole('MANAGER'), async (_req: Request, res: Response) => {
  const [roles, teams, teamAssets, directAssets, teamCredentials, directCredentials] = await Promise.all([
    prisma.user.groupBy({ by: ['role'], where: { deletedAt: null }, _count: { _all: true } }),
    prisma.team.findMany({ include: { _count: { select: { members: true, assets: true, credentials: true } } }, orderBy: { name: 'asc' } }),
    prisma.teamAsset.count(),
    prisma.assetAccess.count(),
    prisma.teamCredential.count(),
    prisma.credentialAccess.count(),
  ]);
  const roleCounts = ['SUPER_ADMIN', 'MANAGER', 'MEMBER', 'VIEWER'].map((role) => ({ role, count: roles.find((item) => item.role === role)?._count._all ?? 0 }));
  res.json({
    usersByRole: roleCounts,
    assignmentTotals: {
      assets: { teamLevel: teamAssets, individual: directAssets },
      credentials: { teamLevel: teamCredentials, individual: directCredentials },
    },
    teams: teams.map((team) => ({ id: team.id, name: team.name, memberCount: team._count.members, assetCount: team._count.assets, credentialCount: team._count.credentials })),
  });
});

router.get('/api/reports/compliance', authenticate, requireRole('MANAGER'), async (req: Request, res: Response) => {
  const { from, to } = getPeriod(req.query);
  const [logs, alerts] = await Promise.all([
    prisma.auditLog.findMany({ where: { createdAt: { gte: from, lte: to } }, select: { action: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 50_000 }),
    prisma.alertEvent.findMany({ where: { triggeredAt: { gte: from, lte: to } }, include: { rule: { select: { id: true, name: true, actionType: true } } }, orderBy: { triggeredAt: 'desc' }, take: 10_000 }),
  ]);
  const actions = new Map<string, number>();
  const trend = new Map<string, number>();
  for (const log of logs) {
    const action = normalizeAction(log.action);
    actions.set(action, (actions.get(action) ?? 0) + 1);
    const date = new Date(Date.UTC(log.createdAt.getUTCFullYear(), log.createdAt.getUTCMonth(), log.createdAt.getUTCDate()));
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const week = date.toISOString().slice(0, 10);
    trend.set(week, (trend.get(week) ?? 0) + 1);
  }
  res.json({
    period: { from, to },
    totalEvents: logs.length,
    triggeredAlerts: alerts.length,
    triggeredRules: new Set(alerts.map((event) => event.ruleId)).size,
    eventsByAction: [...actions.entries()].map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count),
    weeklyTrend: [...trend.entries()].map(([weekOf, count]) => ({ weekOf, count })).sort((a, b) => a.weekOf.localeCompare(b.weekOf)),
    recentAlerts: alerts.map((event) => ({ id: event.id, triggeredAt: event.triggeredAt, count: event.count, rule: event.rule })),
  });
});

export { router as reportsAnalyticsRoutes };