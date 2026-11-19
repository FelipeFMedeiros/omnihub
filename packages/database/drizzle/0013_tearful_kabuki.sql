CREATE TABLE "catalog_import_job_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"external_item_id" varchar(150) NOT NULL,
	"external_variant_id" varchar(100) DEFAULT '' NOT NULL,
	"external_sku" varchar(150),
	"resolved_sku" varchar(100),
	"title" text NOT NULL,
	"remote_revision" varchar(64) NOT NULL,
	"planned_action" varchar(30) NOT NULL,
	"outcome" varchar(20) DEFAULT 'PENDING' NOT NULL,
	"product_id" uuid,
	"mapping_id" uuid,
	"conflict_code" varchar(80),
	"message" varchar(240),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_import_item_action_valid" CHECK ("catalog_import_job_items"."planned_action" IN ('CREATE', 'LINK_EXISTING', 'UPDATE_ALLOWED', 'SKIP_IDENTICAL', 'CONFLICT')),
	CONSTRAINT "catalog_import_item_outcome_valid" CHECK ("catalog_import_job_items"."outcome" IN ('PENDING', 'CREATED', 'LINKED', 'UPDATED', 'SKIPPED', 'CONFLICT', 'FAILED'))
);
--> statement-breakpoint
CREATE TABLE "catalog_import_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"idempotency_key" varchar(120) NOT NULL,
	"source_kind" varchar(20) NOT NULL,
	"connection_id" uuid,
	"erp_destination_id" uuid,
	"mode" varchar(20) NOT NULL,
	"status" varchar(30) DEFAULT 'RUNNING' NOT NULL,
	"actor_user_id" uuid,
	"apply_initial_stock" varchar(1) DEFAULT 'N' NOT NULL,
	"next_cursor" text,
	"max_items" integer DEFAULT 200 NOT NULL,
	"total_discovered" integer DEFAULT 0 NOT NULL,
	"eligible_count" integer DEFAULT 0 NOT NULL,
	"created_count" integer DEFAULT 0 NOT NULL,
	"linked_count" integer DEFAULT 0 NOT NULL,
	"updated_count" integer DEFAULT 0 NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"conflict_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"error_code" varchar(100),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "catalog_import_source_pair" CHECK (("catalog_import_jobs"."source_kind" = 'CONNECTION' AND "catalog_import_jobs"."connection_id" IS NOT NULL AND "catalog_import_jobs"."erp_destination_id" IS NULL) OR ("catalog_import_jobs"."source_kind" = 'ERP' AND "catalog_import_jobs"."erp_destination_id" IS NOT NULL AND "catalog_import_jobs"."connection_id" IS NULL)),
	CONSTRAINT "catalog_import_mode_valid" CHECK ("catalog_import_jobs"."mode" IN ('SELECTED', 'ALL')),
	CONSTRAINT "catalog_import_status_valid" CHECK ("catalog_import_jobs"."status" IN ('RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED')),
	CONSTRAINT "catalog_import_apply_stock_valid" CHECK ("catalog_import_jobs"."apply_initial_stock" IN ('Y', 'N')),
	CONSTRAINT "catalog_import_counts_nonnegative" CHECK ("catalog_import_jobs"."max_items" BETWEEN 1 AND 1000 AND "catalog_import_jobs"."total_discovered" >= 0 AND "catalog_import_jobs"."eligible_count" >= 0 AND "catalog_import_jobs"."created_count" >= 0 AND "catalog_import_jobs"."linked_count" >= 0 AND "catalog_import_jobs"."updated_count" >= 0 AND "catalog_import_jobs"."skipped_count" >= 0 AND "catalog_import_jobs"."conflict_count" >= 0 AND "catalog_import_jobs"."failed_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "erp_destinations" ADD COLUMN "provider_kind" varchar(30) DEFAULT 'OPERATOR_EXTERNAL' NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "last_imported_remote_revision" varchar(64);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "last_imported_product_revision" integer;--> statement-breakpoint
ALTER TABLE "catalog_import_job_items" ADD CONSTRAINT "catalog_import_job_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_import_job_items" ADD CONSTRAINT "catalog_import_job_items_job_id_catalog_import_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."catalog_import_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_import_job_items" ADD CONSTRAINT "catalog_import_item_product_scope" FOREIGN KEY ("workspace_id","product_id") REFERENCES "public"."products"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_import_jobs" ADD CONSTRAINT "catalog_import_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_import_jobs" ADD CONSTRAINT "catalog_import_jobs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_import_jobs" ADD CONSTRAINT "catalog_import_connection_scope" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_import_jobs" ADD CONSTRAINT "catalog_import_erp_scope" FOREIGN KEY ("workspace_id","erp_destination_id") REFERENCES "public"."erp_destinations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_import_item_unique" ON "catalog_import_job_items" USING btree ("job_id","external_item_id","external_variant_id");--> statement-breakpoint
CREATE INDEX "catalog_import_items_workspace_job_idx" ON "catalog_import_job_items" USING btree ("workspace_id","job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_import_jobs_workspace_idempotency" ON "catalog_import_jobs" USING btree ("workspace_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "catalog_import_jobs_workspace_created_idx" ON "catalog_import_jobs" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "erp_destinations" ADD CONSTRAINT "erp_destinations_provider_kind" CHECK ("erp_destinations"."provider_kind" IN ('OPERATOR_EXTERNAL','MANAGED_MOCK_TEMPLATE'));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_last_imported_revision_positive" CHECK ("products"."last_imported_product_revision" IS NULL OR "products"."last_imported_product_revision" >= 1);