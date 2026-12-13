CREATE INDEX IF NOT EXISTS "inbound_messages_line_channel_id_message_id_idx" ON "inbound_messages" USING btree ("line_channel_id",("raw_event" -> 'message' ->> 'id'));--> statement-breakpoint
CREATE TABLE "line_unsent_messages" (
	"line_channel_id" uuid NOT NULL,
	"message_id" text NOT NULL,
	"unsent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "line_unsent_messages_line_channel_id_message_id_pk" PRIMARY KEY("line_channel_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "line_unsent_messages" ADD CONSTRAINT "line_unsent_messages_line_channel_id_line_channels_id_fk" FOREIGN KEY ("line_channel_id") REFERENCES "public"."line_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "unsent_at" timestamp with time zone;