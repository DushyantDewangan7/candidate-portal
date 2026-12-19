CREATE TABLE "attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "attempts_status_ck" CHECK (status in ('PENDING', 'SUCCESS', 'FAILED'))
);
--> statement-breakpoint
CREATE TABLE "fee_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"purpose" text NOT NULL,
	"ref" text DEFAULT '' NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "fee_orders_one_per_purpose" UNIQUE("candidate_id","purpose","ref"),
	CONSTRAINT "fee_orders_status_ck" CHECK (status in ('CREATED', 'PENDING', 'PAID', 'FAILED')),
	CONSTRAINT "fee_orders_purpose_ck" CHECK (purpose in ('EXAM_FEE', 'OBJECTION')),
	CONSTRAINT "fee_orders_amount_ck" CHECK (amount_paise > 0)
);
--> statement-breakpoint
CREATE TABLE "gateway_txns" (
	"gateway_txn_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"status" text NOT NULL,
	"amount_paise" integer,
	"source" text NOT NULL,
	"raw" jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "gateway_txns_status_ck" CHECK (status in ('REPORTED', 'CONFIRMED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"kind" text NOT NULL,
	"gateway_txn_id" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "ledger_kind_txn" UNIQUE("kind","gateway_txn_id"),
	CONSTRAINT "ledger_kind_ck" CHECK (kind in ('CHARGE', 'DUPLICATE_CAPTURE', 'DUPLICATE_REFUND', 'OBJECTION_REFUND')),
	CONSTRAINT "ledger_amount_ck" CHECK (amount_paise > 0)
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
CREATE TABLE "refunds" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"objection_id" text,
	"captured_txn_id" text,
	"idempotency_key" text NOT NULL,
	"candidate_id" text NOT NULL,
	"order_id" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_refund_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "refunds_objection_id_unique" UNIQUE("objection_id"),
	CONSTRAINT "refunds_captured_txn_id_unique" UNIQUE("captured_txn_id"),
	CONSTRAINT "refunds_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "refunds_status_ck" CHECK (status in ('PENDING', 'DONE')),
	CONSTRAINT "refunds_kind_ck" CHECK ((kind = 'OBJECTION' and objection_id is not null) or (kind = 'DUPLICATE' and captured_txn_id is not null))
);
--> statement-breakpoint
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_order_id_fee_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."fee_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attempts_order_idx" ON "attempts" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "attempts_pending_idx" ON "attempts" USING btree ("created_at") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "fee_orders_status_idx" ON "fee_orders" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "gateway_txns_order_idx" ON "gateway_txns" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "gateway_txns_reported_idx" ON "gateway_txns" USING btree ("received_at") WHERE status = 'REPORTED';--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_one_charge_per_order" ON "ledger" USING btree ("order_id") WHERE kind = 'CHARGE';--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_one_objection_refund_per_order" ON "ledger" USING btree ("order_id") WHERE kind = 'OBJECTION_REFUND';--> statement-breakpoint
CREATE INDEX "ledger_order_idx" ON "ledger" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "refunds_pending_idx" ON "refunds" USING btree ("created_at") WHERE status = 'PENDING';