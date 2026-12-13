CREATE TYPE "BillingPlan" AS ENUM ('BASIC', 'PRO', 'ENTERPRISE');
CREATE TYPE "SsoProvider" AS ENUM ('GOOGLE_WORKSPACE', 'MICROSOFT_ENTRA');

CREATE TABLE "organization_settings" (
    "id" TEXT NOT NULL DEFAULT 'organization',
    "name" TEXT NOT NULL DEFAULT 'Kickoff Africa',
    "tenant_domain" TEXT,
    "sso_enabled" BOOLEAN NOT NULL DEFAULT false,
    "sso_provider" "SsoProvider",
    "default_role" "Role" NOT NULL DEFAULT 'MEMBER',
    "enforce_sso" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "organization_settings_pkey" PRIMARY KEY ("id")
);

INSERT INTO "organization_settings" ("id", "name", "updated_at")
VALUES ('organization', 'Kickoff Africa', CURRENT_TIMESTAMP);

CREATE TABLE "billing_settings" (
    "id" TEXT NOT NULL DEFAULT 'billing',
    "plan" "BillingPlan" NOT NULL DEFAULT 'BASIC',
    "billingEmail" TEXT,
    "receiptEmail" TEXT,
    "payment_provider" TEXT NOT NULL DEFAULT 'PAYSTACK',
    "paystack_customer_code" TEXT,
    "paystack_subscription_code" TEXT,
    "paystack_management_url" TEXT,
    "next_billing_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "billing_settings_pkey" PRIMARY KEY ("id")
);

INSERT INTO "billing_settings" ("id", "plan", "payment_provider", "updated_at")
VALUES ('billing', 'BASIC', 'PAYSTACK', CURRENT_TIMESTAMP);

CREATE TABLE "api_usage_monthly" (
    "month" TEXT NOT NULL,
    "api_calls" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "api_usage_monthly_pkey" PRIMARY KEY ("month")
);
