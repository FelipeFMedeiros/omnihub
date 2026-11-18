CREATE TABLE "workspace_catalog_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"primary_source_kind" varchar(20),
	"primary_connection_id" uuid,
	"primary_erp_destination_id" uuid,
	"primary_selection_pending" varchar(1) DEFAULT 'N' NOT NULL,
	"primary_pending_reason" varchar(60),
	"stock_authority" varchar(20) DEFAULT 'HUB' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_user_id" uuid,
	CONSTRAINT "workspace_settings_primary_pair" CHECK (("workspace_catalog_settings"."primary_source_kind" IS NULL AND "workspace_catalog_settings"."primary_connection_id" IS NULL AND "workspace_catalog_settings"."primary_erp_destination_id" IS NULL) OR ("workspace_catalog_settings"."primary_source_kind" = 'CONNECTION' AND "workspace_catalog_settings"."primary_connection_id" IS NOT NULL AND "workspace_catalog_settings"."primary_erp_destination_id" IS NULL) OR ("workspace_catalog_settings"."primary_source_kind" = 'ERP' AND "workspace_catalog_settings"."primary_erp_destination_id" IS NOT NULL AND "workspace_catalog_settings"."primary_connection_id" IS NULL)),
	CONSTRAINT "workspace_settings_pending_valid" CHECK ("workspace_catalog_settings"."primary_selection_pending" IN ('Y', 'N')),
	CONSTRAINT "workspace_settings_stock_authority_valid" CHECK ("workspace_catalog_settings"."stock_authority" IN ('HUB', 'ERP')),
	CONSTRAINT "workspace_settings_revision_positive" CHECK ("workspace_catalog_settings"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "workspace_preference_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"event_type" varchar(40) NOT NULL,
	"actor_user_id" uuid,
	"previous_primary_kind" varchar(20),
	"previous_primary_id" uuid,
	"next_primary_kind" varchar(20),
	"next_primary_id" uuid,
	"previous_stock_authority" varchar(20),
	"next_stock_authority" varchar(20),
	"reason" varchar(200),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_pref_events_type_valid" CHECK ("workspace_preference_events"."event_type" IN ('PRIMARY_SET', 'PRIMARY_CLEARED', 'PRIMARY_INVALIDATED', 'STOCK_AUTHORITY_CHANGED'))
);
--> statement-breakpoint
ALTER TABLE "inventory_ledger" DROP CONSTRAINT "inventory_ledger_reason_valid";--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD COLUMN "actor_user_id" uuid;--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD COLUMN "note" varchar(200);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "status" varchar(20) DEFAULT 'ACTIVE' NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "image_url" varchar(1000);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "variant_group" varchar(120);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "variant_label" varchar(120);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "provenance_source" varchar(30) DEFAULT 'HUB_MANUAL' NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "provenance_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "provenance_erp_destination_id" uuid;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "provenance_external_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "provenance_recorded_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "spoke_mappings" ADD COLUMN "provenance_source" varchar(30) DEFAULT 'HUB_MANUAL' NOT NULL;--> statement-breakpoint
ALTER TABLE "spoke_mappings" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "spoke_mappings" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_catalog_settings" ADD CONSTRAINT "workspace_catalog_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_catalog_settings" ADD CONSTRAINT "workspace_catalog_settings_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_catalog_settings" ADD CONSTRAINT "workspace_settings_primary_connection_scope" FOREIGN KEY ("workspace_id","primary_connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_catalog_settings" ADD CONSTRAINT "workspace_settings_primary_erp_scope" FOREIGN KEY ("workspace_id","primary_erp_destination_id") REFERENCES "public"."erp_destinations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_preference_events" ADD CONSTRAINT "workspace_preference_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_preference_events" ADD CONSTRAINT "workspace_preference_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_pref_events_workspace_time_idx" ON "workspace_preference_events" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_provenance_connection_scope" FOREIGN KEY ("workspace_id","provenance_connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_provenance_erp_scope" FOREIGN KEY ("workspace_id","provenance_erp_destination_id") REFERENCES "public"."erp_destinations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "products_workspace_status_idx" ON "products" USING btree ("workspace_id","status","sku");--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_reason_valid" CHECK ("inventory_ledger"."reason" IN ('INITIAL_BASELINE', 'SALE', 'CANCELLATION', 'ERP_SYNC', 'MANUAL_ADJUST', 'FULFILLMENT'));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_status_valid" CHECK ("products"."status" IN ('DRAFT', 'ACTIVE', 'ARCHIVED'));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_revision_positive" CHECK ("products"."revision" >= 1);--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_archived_at_pair" CHECK (("products"."status" = 'ARCHIVED' AND "products"."archived_at" IS NOT NULL) OR ("products"."status" <> 'ARCHIVED' AND "products"."archived_at" IS NULL));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_provenance_valid" CHECK (("products"."provenance_source" = 'HUB_MANUAL' AND "products"."provenance_connection_id" IS NULL AND "products"."provenance_erp_destination_id" IS NULL) OR ("products"."provenance_source" = 'CONNECTION' AND "products"."provenance_connection_id" IS NOT NULL AND "products"."provenance_erp_destination_id" IS NULL) OR ("products"."provenance_source" = 'ERP' AND "products"."provenance_erp_destination_id" IS NOT NULL AND "products"."provenance_connection_id" IS NULL));--> statement-breakpoint
ALTER TABLE "spoke_mappings" ADD CONSTRAINT "spoke_mappings_provenance_valid" CHECK ("spoke_mappings"."provenance_source" IN ('HUB_MANUAL', 'CONNECTION', 'ERP'));