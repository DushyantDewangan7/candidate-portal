CREATE TABLE "candidates" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	"seat_version" integer DEFAULT 0 NOT NULL,
	"centre_id" text,
	"centre_name" text,
	"district" text,
	"shift_id" text,
	"room" text,
	"seat_no" integer,
	"ground_floor" boolean,
	"scribe" boolean,
	"confirmed_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"pdf_key" text NOT NULL,
	"photo_version" integer NOT NULL,
	"seat_version" integer NOT NULL,
	"centre_id" text NOT NULL,
	"centre_name" text NOT NULL,
	"district" text NOT NULL,
	"shift_id" text NOT NULL,
	"room" text NOT NULL,
	"seat_no" integer NOT NULL,
	"reporting_time" text NOT NULL,
	"run_id" uuid,
	"issued_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	CONSTRAINT "cards_candidate_version_uq" UNIQUE("candidate_id","version")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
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
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"total" integer NOT NULL,
	"done" integer NOT NULL,
	"chunk_size" integer NOT NULL,
	"chunks" integer NOT NULL,
	"progress_seq" integer NOT NULL,
	"requested_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"run_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"status" text NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "tasks_run_id_candidate_id_pk" PRIMARY KEY("run_id","candidate_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_issued_uq" ON "cards" USING btree ("candidate_id") WHERE status = 'ISSUED';--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "tasks_run_status_chunk_idx" ON "tasks" USING btree ("run_id","status","chunk_no");--> statement-breakpoint
CREATE INDEX "tasks_candidate_pending_idx" ON "tasks" USING btree ("candidate_id") WHERE status = 'PENDING';