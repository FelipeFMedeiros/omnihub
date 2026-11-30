CREATE UNIQUE INDEX "spoke_mappings_scope_id" ON "spoke_mappings" USING btree ("workspace_id","id");--> statement-breakpoint
CREATE TABLE "catalog_destination_configs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"destination_kind" varchar(20) NOT NULL,
	"connection_id" uuid,
	"erp_destination_id" uuid,
	"mapping_id" uuid,
	"external_item_id" varchar(150),
	"external_variant_id" varchar(100) DEFAULT '' NOT NULL,
	"external_status" varchar(30),
	"auto_sync_catalog" varchar(1) DEFAULT 'N' NOT NULL,
	"auto_sync_stock" varchar(1) DEFAULT 'N' NOT NULL,
	"consent_recorded_at" timestamp with time zone,
	"consent_actor_user_id" uuid,
	"channel_overrides" jsonb,
	"channel_metadata" jsonb,
	"last_published_product_revision" integer,
	"last_known_remote_revision" varchar(64),
	"last_echo_correlation_id" varchar(120),
	"last_echo_at" timestamp with time zone,
	"last_echo_stock" integer,
	"last_operation_id" uuid,
	"last_operation_status" varchar(30),
	"last_safe_action" varchar(30),
	"last_synced_at" timestamp with time zone,
	"last_error_code" varchar(100),
	"last_error_message" varchar(240),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_dest_cfg_pair" CHECK (("catalog_destination_configs"."destination_kind" = 'CONNECTION' AND "catalog_destination_configs"."connection_id" IS NOT NULL AND "catalog_destination_configs"."erp_destination_id" IS NULL) OR ("catalog_destination_configs"."destination_kind" = 'ERP' AND "catalog_destination_configs"."erp_destination_id" IS NOT NULL AND "catalog_destination_configs"."connection_id" IS NULL)),
	CONSTRAINT "catalog_dest_cfg_flags" CHECK ("catalog_destination_configs"."auto_sync_catalog" IN ('Y', 'N') AND "catalog_destination_configs"."auto_sync_stock" IN ('Y', 'N')),
	CONSTRAINT "catalog_dest_cfg_rev" CHECK ("catalog_destination_configs"."last_published_product_revision" IS NULL OR "catalog_destination_configs"."last_published_product_revision" >= 1),
	CONSTRAINT "catalog_dest_cfg_echo_stock" CHECK ("catalog_destination_configs"."last_echo_stock" IS NULL OR "catalog_destination_configs"."last_echo_stock" >= 0)
);
--> statement-breakpoint
CREATE TABLE "catalog_sync_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"idempotency_key" varchar(150) NOT NULL,
	"product_id" uuid NOT NULL,
	"destination_kind" varchar(20) NOT NULL,
	"connection_id" uuid,
	"erp_destination_id" uuid,
	"connection_generation" integer,
	"operation_type" varchar(30) NOT NULL,
	"product_revision" integer NOT NULL,
	"status" varchar(30) DEFAULT 'QUEUED' NOT NULL,
	"safe_action" varchar(30) DEFAULT 'NONE' NOT NULL,
	"payload" jsonb NOT NULL,
	"result_snapshot" jsonb,
	"external_item_id" varchar(150),
	"external_variant_id" varchar(100) DEFAULT '' NOT NULL,
	"correlation_id" varchar(120) NOT NULL,
	"actor_user_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"error_code" varchar(100),
	"error_message" varchar(240),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "catalog_sync_ops_dest_pair" CHECK (("catalog_sync_operations"."destination_kind" = 'CONNECTION' AND "catalog_sync_operations"."connection_id" IS NOT NULL AND "catalog_sync_operations"."erp_destination_id" IS NULL) OR ("catalog_sync_operations"."destination_kind" = 'ERP' AND "catalog_sync_operations"."erp_destination_id" IS NOT NULL AND "catalog_sync_operations"."connection_id" IS NULL)),
	CONSTRAINT "catalog_sync_ops_type_valid" CHECK ("catalog_sync_operations"."operation_type" IN ('LINK_EXISTING', 'PUBLISH_NEW', 'UPDATE_CATALOG', 'SYNC_STOCK', 'RECONCILE_UNCERTAIN')),
	CONSTRAINT "catalog_sync_ops_status_valid" CHECK ("catalog_sync_operations"."status" IN ('QUEUED', 'PROCESSING', 'APPLIED', 'REQUIRES_DATA', 'UNSUPPORTED', 'FAILED', 'UNCERTAIN', 'CONFLICT', 'SUPERSEDED')),
	CONSTRAINT "catalog_sync_ops_safe_action_valid" CHECK ("catalog_sync_operations"."safe_action" IN ('NONE', 'RETRY', 'RECONCILE', 'FIX_DATA', 'REAUTH', 'RESOLVE_CONFLICT')),
	CONSTRAINT "catalog_sync_ops_rev_attempts" CHECK ("catalog_sync_operations"."product_revision" >= 1 AND "catalog_sync_operations"."attempts" >= 0),
	CONSTRAINT "catalog_sync_ops_lease_pair" CHECK (("catalog_sync_operations"."lease_token" IS NULL) = ("catalog_sync_operations"."lease_until" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "catalog_destination_configs" ADD CONSTRAINT "catalog_destination_configs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_destination_configs" ADD CONSTRAINT "catalog_destination_configs_consent_actor_user_id_users_id_fk" FOREIGN KEY ("consent_actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_destination_configs" ADD CONSTRAINT "catalog_dest_cfg_product_scope" FOREIGN KEY ("workspace_id","product_id") REFERENCES "public"."products"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_destination_configs" ADD CONSTRAINT "catalog_dest_cfg_connection_scope" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_destination_configs" ADD CONSTRAINT "catalog_dest_cfg_erp_scope" FOREIGN KEY ("workspace_id","erp_destination_id") REFERENCES "public"."erp_destinations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_destination_configs" ADD CONSTRAINT "catalog_dest_cfg_mapping_scope" FOREIGN KEY ("workspace_id","mapping_id") REFERENCES "public"."spoke_mappings"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_sync_operations" ADD CONSTRAINT "catalog_sync_operations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_sync_operations" ADD CONSTRAINT "catalog_sync_operations_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_sync_operations" ADD CONSTRAINT "catalog_sync_ops_product_scope" FOREIGN KEY ("workspace_id","product_id") REFERENCES "public"."products"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_sync_operations" ADD CONSTRAINT "catalog_sync_ops_connection_scope" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_sync_operations" ADD CONSTRAINT "catalog_sync_ops_erp_scope" FOREIGN KEY ("workspace_id","erp_destination_id") REFERENCES "public"."erp_destinations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_dest_cfg_connection_unique" ON "catalog_destination_configs" USING btree ("workspace_id","product_id","connection_id") WHERE "catalog_destination_configs"."connection_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_dest_cfg_erp_unique" ON "catalog_destination_configs" USING btree ("workspace_id","product_id","erp_destination_id") WHERE "catalog_destination_configs"."erp_destination_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "catalog_dest_cfg_product_idx" ON "catalog_destination_configs" USING btree ("workspace_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_sync_ops_workspace_idempotency" ON "catalog_sync_operations" USING btree ("workspace_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "catalog_sync_ops_worker_idx" ON "catalog_sync_operations" USING btree ("status","lease_until","created_at");--> statement-breakpoint
CREATE INDEX "catalog_sync_ops_product_idx" ON "catalog_sync_operations" USING btree ("workspace_id","product_id","created_at");