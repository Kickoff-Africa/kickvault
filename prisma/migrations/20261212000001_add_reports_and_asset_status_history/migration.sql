CREATE TYPE "ReportFrequency" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');
CREATE TYPE "ReportFormat" AS ENUM ('PDF', 'CSV', 'XLSX');
CREATE TYPE "ReportPermission" AS ENUM ('RUN', 'MANAGE');

CREATE TABLE "asset_status_history" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "status" "AssetStatus" NOT NULL,
    "entered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "exited_at" TIMESTAMP(3),
    CONSTRAINT "asset_status_history_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "asset_status_history_asset_id_entered_at_idx" ON "asset_status_history"("asset_id", "entered_at");
CREATE INDEX "asset_status_history_status_entered_at_idx" ON "asset_status_history"("status", "entered_at");
ALTER TABLE "asset_status_history" ADD CONSTRAINT "asset_status_history_asset_id_fkey"
  FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "asset_status_history" ("id", "asset_id", "status", "entered_at")
SELECT 'legacy-' || "id", "id", "status", CURRENT_TIMESTAMP
FROM "assets"
WHERE "deleted_at" IS NULL;

CREATE TABLE "saved_reports" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "source" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "last_run_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "saved_reports_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "saved_reports_created_by_id_idx" ON "saved_reports"("created_by_id");
ALTER TABLE "saved_reports" ADD CONSTRAINT "saved_reports_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "saved_report_shares" (
    "id" TEXT NOT NULL,
    "report_id" TEXT NOT NULL,
    "user_id" TEXT,
    "role" "Role",
    "permission" "ReportPermission" NOT NULL DEFAULT 'RUN',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "saved_report_shares_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "saved_report_shares_target_check" CHECK (("user_id" IS NOT NULL AND "role" IS NULL) OR ("user_id" IS NULL AND "role" IS NOT NULL))
);

CREATE UNIQUE INDEX "saved_report_shares_report_id_user_id_key" ON "saved_report_shares"("report_id", "user_id");
CREATE UNIQUE INDEX "saved_report_shares_report_id_role_key" ON "saved_report_shares"("report_id", "role");
CREATE INDEX "saved_report_shares_user_id_idx" ON "saved_report_shares"("user_id");
ALTER TABLE "saved_report_shares" ADD CONSTRAINT "saved_report_shares_report_id_fkey"
  FOREIGN KEY ("report_id") REFERENCES "saved_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "saved_report_shares" ADD CONSTRAINT "saved_report_shares_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "scheduled_reports" (
    "id" TEXT NOT NULL,
    "report_id" TEXT NOT NULL,
    "frequency" "ReportFrequency" NOT NULL,
    "day_of_week" INTEGER,
    "day_of_month" INTEGER,
    "time" VARCHAR(5) NOT NULL DEFAULT '08:00',
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Lagos',
    "format" "ReportFormat" NOT NULL DEFAULT 'PDF',
    "recipients" TEXT[] NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "next_run_at" TIMESTAMP(3),
    "last_run_at" TIMESTAMP(3),
    "last_status" TEXT,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "scheduled_reports_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "scheduled_reports_time_check" CHECK ("time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
    CONSTRAINT "scheduled_reports_weekday_check" CHECK ("day_of_week" IS NULL OR "day_of_week" BETWEEN 0 AND 6),
    CONSTRAINT "scheduled_reports_monthday_check" CHECK ("day_of_month" IS NULL OR "day_of_month" BETWEEN 1 AND 31),
    CONSTRAINT "scheduled_reports_recipients_check" CHECK (cardinality("recipients") > 0)
);

CREATE UNIQUE INDEX "scheduled_reports_report_id_key" ON "scheduled_reports"("report_id");
CREATE INDEX "scheduled_reports_enabled_next_run_at_idx" ON "scheduled_reports"("enabled", "next_run_at");
ALTER TABLE "scheduled_reports" ADD CONSTRAINT "scheduled_reports_report_id_fkey"
  FOREIGN KEY ("report_id") REFERENCES "saved_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;