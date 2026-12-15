import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import { parse } from '../../lib/validate.js';
import { updateBillingSettingsSchema, updateOrganizationSettingsSchema } from './settings.validation.js';
import * as service from './settings.service.js';

const router = Router();
const superAdmin = [authenticate, requireRole()];

router.get('/api/settings/billing', ...superAdmin, async (_req: Request, res: Response) => {
  res.json(await service.getBillingSettings());
});

router.patch('/api/settings/billing', ...superAdmin, async (req: Request, res: Response) => {
  res.json(await service.updateBillingSettings(parse(updateBillingSettingsSchema, req.body)));
});

router.post('/api/settings/billing/paystack/manage', ...superAdmin, async (_req: Request, res: Response) => {
  res.json(await service.getPaystackManagementLink());
});

router.get('/api/settings/organization', ...superAdmin, async (_req: Request, res: Response) => {
  res.json(await service.getOrganizationSettings());
});

router.patch('/api/settings/organization', ...superAdmin, async (req: Request, res: Response) => {
  res.json(await service.updateOrganizationSettings(parse(updateOrganizationSettingsSchema, req.body)));
});

export { router as settingsRoutes };
