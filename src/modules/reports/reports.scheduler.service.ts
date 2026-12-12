import { prisma } from '../../config/database.js';
import { logger } from '../../lib/logger.js';
import { sendScheduledReportEmail } from '../../services/email.service.js';
import { calculateNextScheduleRun, renderSavedReportFile } from './reports.custom.routes.js';

const POLL_INTERVAL_MS = 30_000;
const CLAIM_LEASE_MS = 10 * 60_000;
const BATCH_SIZE = 20;

export async function processDueScheduledReports(now = new Date()): Promise<number> {
  const staleBefore = new Date(now.getTime() - CLAIM_LEASE_MS);
  const due = await prisma.scheduledReport.findMany({
    where: {
      enabled: true,
      nextRunAt: { lte: now },
      OR: [
        { lastStatus: { not: 'RUNNING' } },
        { lastRunAt: null },
        { lastRunAt: { lt: staleBefore } },
      ],
    },
    include: { report: { select: { id: true, name: true, config: true } } },
    orderBy: { nextRunAt: 'asc' },
    take: BATCH_SIZE,
  });

  let processed = 0;
  for (const schedule of due) {
    const claimedAt = new Date();
    const claim = await prisma.scheduledReport.updateMany({
      where: {
        id: schedule.id,
        enabled: true,
        nextRunAt: schedule.nextRunAt,
        OR: [
          { lastStatus: { not: 'RUNNING' } },
          { lastRunAt: null },
          { lastRunAt: { lt: staleBefore } },
        ],
      },
      data: { lastStatus: 'RUNNING', lastRunAt: claimedAt, lastError: null },
    });
    if (claim.count === 0) continue;

    processed++;
    try {
      if (schedule.format === 'XLSX') throw new Error('XLSX scheduled exports are not supported');
      const file = await renderSavedReportFile(
        schedule.report.id,
        schedule.report.name,
        schedule.report.config,
        schedule.format.toLowerCase() as 'csv' | 'pdf',
      );
      await Promise.all(schedule.recipients.map((recipient) => sendScheduledReportEmail(recipient, schedule.report.name, file)));

      const completedAt = new Date();
      await prisma.savedReport.update({ where: { id: schedule.reportId }, data: { lastRunAt: completedAt } });
      await prisma.scheduledReport.update({
        where: { id: schedule.id },
        data: {
          lastRunAt: completedAt,
          lastStatus: 'SUCCESS',
          lastError: null,
          nextRunAt: calculateNextScheduleRun(schedule, completedAt),
        },
      });
    } catch (error) {
      const completedAt = new Date();
      const message = error instanceof Error ? error.message : 'Scheduled report failed';
      logger.error({ err: error, scheduleId: schedule.id, reportId: schedule.reportId }, 'Scheduled report delivery failed');
      await prisma.scheduledReport.update({
        where: { id: schedule.id },
        data: {
          lastRunAt: completedAt,
          lastStatus: 'FAILED',
          lastError: message.slice(0, 1000),
          nextRunAt: calculateNextScheduleRun(schedule, completedAt),
        },
      });
    }
  }
  return processed;
}

export function startScheduledReportWorker() {
  const poll = () => {
    void processDueScheduledReports().catch((error) => logger.error({ err: error }, 'Scheduled report poll failed'));
  };
  poll();
  const timer = setInterval(poll, POLL_INTERVAL_MS);
  timer.unref();
  return timer;
}