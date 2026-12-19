CREATE TABLE "cards" (
	"card_id" text PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"masked_name" text NOT NULL,
	"centre_id" text NOT NULL,
	"centre_name" text NOT NULL,
	"shift_id" text NOT NULL,
	"room" text NOT NULL,
	"seat_no" integer NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text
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
CREATE TABLE "results" (
	"revision_no" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"masked_name" text NOT NULL,
	"dob" text NOT NULL,
	"shift_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"key_version" integer NOT NULL,
	"normalisation_version" integer NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"normalised" numeric(10, 2) NOT NULL,
	"rank" integer NOT NULL,
	"selection" text,
	CONSTRAINT "results_revision_no_candidate_id_pk" PRIMARY KEY("revision_no","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"revision_no" integer PRIMARY KEY NOT NULL,
	"visible_from" timestamp with time zone,
	"armed" boolean NOT NULL,
	"loaded" boolean NOT NULL,
	"reason" text,
	"normalisation_version" integer,
	"key_versions" jsonb,
	"merit_hash" text,
	"count" integer,
	"results_object_key" text,
	"staged_at" timestamp with time zone,
	"disarmed_at" timestamp with time zone,
	"disarm_reason" text
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"total" integer NOT NULL,
	"done" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cards_candidate_version_uq" ON "cards" USING btree ("candidate_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_valid_uq" ON "cards" USING btree ("candidate_id") WHERE status = 'VALID';--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;