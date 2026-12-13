import { Prisma, type BillingPlan, type Role, type SsoProvider } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { NotFoundError } from '../../lib/errors.js';

const PLAN_LIMITS: Record<BillingPlan, { users: number | null; assets: number | null; credentials: number | null; apiCalls: number | null }> = {
  BASIC: { users: 10, assets: 50, credentials: 50, apiCalls: 1000 },
  PRO: { users: 50, assets: 500, credentials: 500, apiCalls: 10_000 },
  ENTERPRISE: { users: null, assets: null, credentials: null, apiCalls: null },
};

const PLAN_COMPARISON = {
  BASIC: { monthlyPriceMinor: 15_000_00, currency: 'NGN', features: { users: 10, assets: 50, credentials: 50 } },
  PRO: { monthlyPriceMinor: null, currency: 'NGN', features: { users: 50, assets: 500, credentials: 500 } },
  ENTERPRISE: { monthlyPriceMinor: null, currency: 'NGN', features: { users: null, assets: null, credentials: null } },
};

export async function getBillingSettings() {
  const settings = await prisma.billingSettings.upsert({
    where: { id: 'billing' },
    create: { id: 'billing' },
    update: {},
  });
  const month = new Date().toISOString().slice(0, 7);
  const [userCount, assetCount, credentialCount, usage] = await Promise.all([
    prisma.user.count({ where: { deletedAt: null } }),
    prisma.asset.count({ where: { deletedAt: null } }),
    prisma.credential.count({ where: { deletedAt: null } }),
    prisma.apiUsageMonthly.findUnique({ where: { month } }),
  ]);
  const limits = PLAN_LIMITS[settings.plan];
  const usageData = {
    users: { used: userCount, limit: limits.users },
    assets: { used: assetCount, limit: limits.assets },
    credentials: { used: credentialCount, limit: limits.credentials },
    apiCalls: { used: usage?.apiCalls ?? 0, limit: limits.apiCalls },
  };
  return {
    plan: settings.plan,
    monthlyPriceMinor: PLAN_COMPARISON[settings.plan].monthlyPriceMinor,
    currency: 'NGN',
    nextBillingAt: settings.nextBillingAt,
    billingEmail: settings.billingEmail,
    receiptEmail: settings.receiptEmail,
    paymentProvider: settings.paymentProvider,
    paystack: {
      customerCode: settings.paystackCustomerCode,
      subscriptionCode: settings.paystackSubscriptionCode,
      managementUrl: settings.paystackManagementUrl,
    },
    usage: usageData,
    planComparison: PLAN_COMPARISON,
  };
}

export async function updateBillingSettings(input: {
  plan?: BillingPlan;
  billingEmail?: string | null;
  receiptEmail?: string | null;
  paystackCustomerCode?: string | null;
  paystackSubscriptionCode?: string | null;
  paystackManagementUrl?: string | null;
  nextBillingAt?: string | null;
}) {
  const data: Prisma.BillingSettingsUpdateInput = {
    ...(input.plan !== undefined && { plan: input.plan }),
    ...(input.billingEmail !== undefined && { billingEmail: input.billingEmail }),
    ...(input.receiptEmail !== undefined && { receiptEmail: input.receiptEmail }),
    ...(input.paystackCustomerCode !== undefined && { paystackCustomerCode: input.paystackCustomerCode }),
    ...(input.paystackSubscriptionCode !== undefined && { paystackSubscriptionCode: input.paystackSubscriptionCode }),
    ...(input.paystackManagementUrl !== undefined && { paystackManagementUrl: input.paystackManagementUrl }),
    ...(input.nextBillingAt !== undefined && { nextBillingAt: input.nextBillingAt ? new Date(input.nextBillingAt) : null }),
  };
  await prisma.billingSettings.upsert({ where: { id: 'billing' }, create: { id: 'billing', ...data }, update: data });
  return getBillingSettings();
}

export async function getPaystackManagementLink() {
  const settings = await prisma.billingSettings.findUnique({ where: { id: 'billing' } });
  if (!settings?.paystackManagementUrl) throw new NotFoundError('Paystack billing portal is not configured');
  return { provider: settings.paymentProvider, url: settings.paystackManagementUrl };
}

export async function getOrganizationSettings() {
  return prisma.organizationSettings.upsert({
    where: { id: 'organization' },
    create: { id: 'organization' },
    update: {},
  });
}

export async function updateOrganizationSettings(input: {
  name?: string;
  tenantDomain?: string | null;
  ssoEnabled?: boolean;
  ssoProvider?: SsoProvider | null;
  defaultRole?: Role;
  enforceSso?: boolean;
}) {
  await prisma.organizationSettings.upsert({
    where: { id: 'organization' },
    create: { id: 'organization', ...input },
    update: input,
  });
  return getOrganizationSettings();
}
