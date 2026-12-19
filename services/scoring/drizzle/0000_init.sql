CREATE TABLE "answer_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"shift_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"entries" jsonb NOT NULL,
	"published_by" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "answer_keys_shift_version_uq" UNIQUE("shift_id","version")
);
--> statement-breakpoint
CREATE TABLE "attendance" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"centre_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"centre_seq" integer NOT NULL,
	"present" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	"dept_prefs" jsonb NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "helpdesk_lookups" (
	"id" text PRIMARY KEY NOT NULL,
	"staff_sub" text NOT NULL,
	"candidate_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "normalisation_inputs" (
	"version" integer NOT NULL,
	"sheet_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"key_version_id" text NOT NULL,
	CONSTRAINT "normalisation_inputs_version_sheet_id_pk" PRIMARY KEY("version","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "normalisations" (
	"version" integer PRIMARY KEY NOT NULL,
	"params" jsonb NOT NULL,
	"key_version_ids" jsonb NOT NULL,
	"key_versions" jsonb NOT NULL,
	"overrides" jsonb NOT NULL,
	"input_hash" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" text PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"question_no" integer NOT NULL,
	"claim" text NOT NULL,
	"key_version_id" text NOT NULL,
	"status" text NOT NULL,
	"order_id" text,
	"refunded" boolean DEFAULT false NOT NULL,
	"decided_key_version_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	CONSTRAINT "objections_candidate_question_uq" UNIQUE("candidate_id","question_no")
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
CREATE TABLE "rescoring_chunks" (
	"run_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"sheet_ids" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"done_at" timestamp with time zone,
	CONSTRAINT "rescoring_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "rescoring_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"shift_id" text NOT NULL,
	"key_version_id" text NOT NULL,
	"status" text NOT NULL,
	"total_sheets" integer NOT NULL,
	"total_chunks" integer NOT NULL,
	"done_chunks" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "results" (
	"revision_no" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	"shift_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"key_version_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"normalisation_version" integer NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"rank" integer NOT NULL,
	"selection" text,
	CONSTRAINT "results_revision_no_candidate_id_pk" PRIMARY KEY("revision_no","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"revision_no" integer PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"visible_from" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"normalisation_version" integer NOT NULL,
	"key_version_ids" jsonb NOT NULL,
	"key_versions" jsonb NOT NULL,
	"vacancies" jsonb NOT NULL,
	"merit_hash" text NOT NULL,
	"results_object_key" text NOT NULL,
	"count" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"disarmed_at" timestamp with time zone,
	"disarm_reason" text,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sheet_scores" (
	"sheet_id" text NOT NULL,
	"key_version_id" text NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"scored_by" text NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheet_scores_sheet_id_key_version_id_pk" PRIMARY KEY("sheet_id","key_version_id")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"serial" text,
	"candidate_id" text NOT NULL,
	"shift_id" text,
	"responses" text,
	"image_key" text,
	"sha256" text,
	"source" text,
	"status" text NOT NULL,
	"flag_reason" text,
	"agg_version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vacancies" (
	"department_id" text PRIMARY KEY NOT NULL,
	"seats" integer NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "objections_shift_status_idx" ON "objections" USING btree ("shift_id","status");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "rescoring_chunks_status_idx" ON "rescoring_chunks" USING btree ("status");--> statement-breakpoint
CREATE INDEX "results_revision_rank_idx" ON "results" USING btree ("revision_no","rank");--> statement-breakpoint
CREATE INDEX "sheet_scores_key_idx" ON "sheet_scores" USING btree ("key_version_id");--> statement-breakpoint
CREATE INDEX "sheets_shift_status_idx" ON "sheets" USING btree ("shift_id","status");--> statement-breakpoint
CREATE INDEX "sheets_candidate_idx" ON "sheets" USING btree ("candidate_id");