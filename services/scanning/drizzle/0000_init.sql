CREATE TABLE "attendance" (
	"candidate_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"present" boolean NOT NULL,
	"centre_seq" integer NOT NULL,
	CONSTRAINT "attendance_candidate_id_shift_id_pk" PRIMARY KEY("candidate_id","shift_id")
);
--> statement-breakpoint
CREATE TABLE "attendance_batches" (
	"centre_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"centre_seq" integer NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_batches_centre_id_shift_id_pk" PRIMARY KEY("centre_id","shift_id")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"manifest_hash" text NOT NULL,
	"expected" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "manifest_entries" (
	"batch_id" text NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "manifest_entries_batch_id_serial_pk" PRIMARY KEY("batch_id","serial")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"aggregate_id" text NOT NULL,
	"aggregate_version" integer DEFAULT 1 NOT NULL,
	"payload" jsonb NOT NULL,
	"trace_id" text NOT NULL,
	"causation_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "quarantine" (
	"serial" text PRIMARY KEY NOT NULL,
	"sheet_id" text NOT NULL,
	"sha256" text NOT NULL,
	"error" text NOT NULL,
	"attempts" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_tasks" (
	"task_id" text PRIMARY KEY NOT NULL,
	"sheet_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text
);
--> statement-breakpoint
CREATE TABLE "sheet_conflicts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"serial" text NOT NULL,
	"batch_id" text NOT NULL,
	"existing_sha" text NOT NULL,
	"new_sha" text NOT NULL,
	"image_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheet_conflicts_serial_sha" UNIQUE("serial","new_sha")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"batch_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"status" text NOT NULL,
	"flag_reason" text,
	"candidate_id" text,
	"shift_id" text,
	"responses" text,
	"source" text,
	"version" integer DEFAULT 1 NOT NULL,
	"uploaded_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheets_serial_unique" UNIQUE("serial")
);
--> statement-breakpoint
CREATE INDEX "attendance_centre_idx" ON "attendance" USING btree ("centre_id","shift_id");--> statement-breakpoint
CREATE INDEX "manifest_serial_idx" ON "manifest_entries" USING btree ("serial","sha256");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "review_tasks_open_idx" ON "review_tasks" USING btree ("sheet_id") WHERE status = 'OPEN';--> statement-breakpoint
CREATE INDEX "review_tasks_status_idx" ON "review_tasks" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "sheets_status_idx" ON "sheets" USING btree ("status","uploaded_at");--> statement-breakpoint
CREATE INDEX "sheets_candidate_idx" ON "sheets" USING btree ("candidate_id","shift_id");