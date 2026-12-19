CREATE SEQUENCE "public"."candidate_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1000000 CACHE 1;--> statement-breakpoint
CREATE TABLE "applications" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	"phone" text NOT NULL,
	"has_whatsapp" boolean NOT NULL,
	"district_prefs" jsonb NOT NULL,
	"dept_prefs" jsonb NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"waiver_eligible" boolean NOT NULL,
	"status" text NOT NULL,
	"fee_mode" text,
	"photo_key" text NOT NULL,
	"photo_version" integer NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone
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
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text NOT NULL,
	"candidate_id" text,
	"department_id" text,
	"hub_id" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username"),
	CONSTRAINT "users_candidate_id_unique" UNIQUE("candidate_id")
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;