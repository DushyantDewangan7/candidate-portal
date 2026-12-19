CREATE TABLE "attempts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"intent_id" bigint NOT NULL,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"vendor_msg_id" text,
	"queued_at" timestamp with time zone NOT NULL,
	"enqueued_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "attempts_intent_channel_uq" UNIQUE("intent_id","channel"),
	CONSTRAINT "attempts_channel_vendor_msg_uq" UNIQUE("channel","vendor_msg_id")
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"has_whatsapp" boolean NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dept_counters" (
	"department_id" text PRIMARY KEY NOT NULL,
	"last_seq" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dept_deliveries" (
	"department_id" text NOT NULL,
	"seq" integer NOT NULL,
	"revision_no" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"voided" boolean DEFAULT false NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"first_attempt_at" timestamp with time zone,
	"last_error" text,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	"gave_up_at" timestamp with time zone,
	CONSTRAINT "dept_deliveries_department_id_seq_pk" PRIMARY KEY("department_id","seq")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "intents" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	"revision_no" integer,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"release_at" timestamp with time zone,
	"status" text NOT NULL,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "intents_candidate_kind_ref_uq" UNIQUE("candidate_id","kind","ref")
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
CREATE TABLE "revisions" (
	"revision_no" integer PRIMARY KEY NOT NULL,
	"visible_from" timestamp with time zone,
	"armed" boolean NOT NULL,
	"reason" text,
	"staged_at" timestamp with time zone,
	"disarmed_at" timestamp with time zone,
	"disarm_reason" text
);
--> statement-breakpoint
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_intent_id_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attempts_sent_idx" ON "attempts" USING btree ("channel","sent_at") WHERE status = 'SENT';--> statement-breakpoint
CREATE INDEX "attempts_unenqueued_idx" ON "attempts" USING btree ("id") WHERE status = 'QUEUED' and enqueued_at is null;--> statement-breakpoint
CREATE INDEX "dept_deliveries_pending_idx" ON "dept_deliveries" USING btree ("department_id","seq") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "intents_pending_idx" ON "intents" USING btree ("release_at","id") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "intents_revision_idx" ON "intents" USING btree ("revision_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;