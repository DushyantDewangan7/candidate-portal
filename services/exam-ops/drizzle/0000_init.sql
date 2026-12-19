CREATE SEQUENCE "public"."allocation_run_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"centre_id" text,
	"reason" text,
	"failure_reason" text,
	"input_hash" text,
	"output_hash" text,
	"candidates" integer,
	"assigned" integer,
	"changed" integer,
	"outside_preference" jsonb,
	"candidate_seq_max" bigint,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "attendance_reports" (
	"centre_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"centre_seq" integer NOT NULL,
	"records" jsonb NOT NULL,
	"reported_by" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_reports_centre_id_shift_id_pk" PRIMARY KEY("centre_id","shift_id")
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"district_prefs" jsonb NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"assignment_version" integer DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"address" text NOT NULL,
	"seats_per_shift" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"scribe_seats" integer NOT NULL,
	"room_size" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text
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
CREATE TABLE "seats" (
	"id" text PRIMARY KEY NOT NULL,
	"centre_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"seat_no" integer NOT NULL,
	"room" text NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe_ok" boolean NOT NULL,
	"candidate_id" text,
	CONSTRAINT "seats_candidate_id_unique" UNIQUE("candidate_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "allocation_runs_one_active_full_uq" ON "allocation_runs" USING btree ("kind") WHERE kind = 'FULL' and status in ('QUEUED', 'RUNNING');--> statement-breakpoint
CREATE UNIQUE INDEX "allocation_runs_one_cancel_per_centre_uq" ON "allocation_runs" USING btree ("centre_id") WHERE kind = 'CENTRE_CANCELLED' and status <> 'FAILED';--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "seats_centre_shift_no_uq" ON "seats" USING btree ("centre_id","shift_id","seat_no");--> statement-breakpoint
CREATE INDEX "seats_free_idx" ON "seats" USING btree ("centre_id") WHERE candidate_id is null;