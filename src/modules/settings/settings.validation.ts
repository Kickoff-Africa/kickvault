import { z } from 'zod';

export const updateOrganizationSettingsSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  tenantDomain: z.string().trim().max(253).nullable().optional(),
  ssoEnabled: z.boolean().optional(),
  ssoProvider: z.enum(['GOOGLE_WORKSPACE', 'MICROSOFT_ENTRA']).nullable().optional(),
  defaultRole: z.enum(['SUPER_ADMIN', 'MANAGER', 'MEMBER', 'VIEWER']).optional(),
  enforceSso: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, 'At least one setting is required');

export const updateBillingSettingsSchema = z.object({
  plan: z.enum(['BASIC', 'PRO', 'ENTERPRISE']).optional(),
  billingEmail: z.email().nullable().optional(),
  receiptEmail: z.email().nullable().optional(),
  paystackCustomerCode: z.string().trim().max(120).nullable().optional(),
  paystackSubscriptionCode: z.string().trim().max(120).nullable().optional(),
  paystackManagementUrl: z.url().nullable().optional(),
  nextBillingAt: z.iso.datetime({ offset: true }).nullable().optional(),
}).refine((value) => Object.keys(value).length > 0, 'At least one setting is required');
