CREATE TABLE "card_changes" (
	"version" text NOT NULL,
	"uid" bigint NOT NULL,
	"card" json,
	CONSTRAINT "card_changes_pkey" PRIMARY KEY("version","uid")
);
--> statement-breakpoint
CREATE TABLE "classifications" (
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"classifier" text NOT NULL,
	"prompt_ver" text NOT NULL,
	"terms_hash" text NOT NULL,
	"glossary_ver" text NOT NULL,
	"model" text NOT NULL,
	"candidates" jsonb NOT NULL,
	"answers" jsonb NOT NULL,
	"images_seen" boolean NOT NULL,
	"why" text,
	"stance" real NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "classifications_pkey" PRIMARY KEY("pid","content_hash","classifier","prompt_ver","terms_hash")
);
--> statement-breakpoint
CREATE TABLE "feedback" (
	"uid" bigint NOT NULL,
	"label" text NOT NULL,
	"install" text NOT NULL,
	"reason" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_pkey" PRIMARY KEY("uid","label","install")
);
--> statement-breakpoint
CREATE TABLE "hot_classifications" (
	"tid" bigint NOT NULL,
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"subject_hash" text NOT NULL,
	"classifier" text NOT NULL,
	"prompt_ver" text NOT NULL,
	"glossary_ver" text NOT NULL,
	"model" text NOT NULL,
	"candidates" jsonb NOT NULL,
	"answers" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hot_classifications_pkey" PRIMARY KEY("tid","pid","content_hash","subject_hash","classifier","prompt_ver","glossary_ver")
);
--> statement-breakpoint
CREATE TABLE "hot_replies" (
	"tid" bigint NOT NULL,
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"uid" bigint NOT NULL,
	"text" text,
	"image_only" boolean NOT NULL,
	"observers" text[] NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hot_replies_pkey" PRIMARY KEY("tid","pid","content_hash")
);
--> statement-breakpoint
CREATE TABLE "model_requests" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "model_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"classifier" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"usd" real NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "optouts" (
	"uid" bigint PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "overrides" (
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"uid" bigint NOT NULL,
	"stances" jsonb NOT NULL,
	"purpose" text,
	"sarcasm" boolean,
	"source" text NOT NULL,
	"by" text NOT NULL,
	"note" text,
	"item" jsonb,
	"item_uids" bigint[],
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "overrides_pkey" PRIMARY KEY("pid","content_hash"),
	CONSTRAINT "overrides_source" CHECK ("overrides"."source" in ('random', 'case'))
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"tid" bigint NOT NULL,
	"fid" integer NOT NULL,
	"uid" bigint NOT NULL,
	"postdate" timestamp with time zone NOT NULL,
	"own_text" text,
	"text_hash" text NOT NULL,
	"quoted_text" text,
	"lou" integer,
	"quoted_pid" bigint,
	"quoted_uid" bigint,
	"images" text[],
	"quoted_images" text[],
	"image_only" boolean NOT NULL,
	"has_image" boolean NOT NULL,
	"observers" text[] NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "posts_pkey" PRIMARY KEY("pid","content_hash")
);
--> statement-breakpoint
CREATE TABLE "skipped_replies" (
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"glossary_ver" text NOT NULL,
	CONSTRAINT "skipped_replies_pkey" PRIMARY KEY("pid","content_hash","glossary_ver")
);
--> statement-breakpoint
CREATE TABLE "table_versions" (
	"version" text PRIMARY KEY NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	"collect" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "thread_fields" (
	"tid" bigint NOT NULL,
	"field" text NOT NULL,
	"content_hash" text NOT NULL,
	"value" text,
	"uid" bigint,
	"observers" text[] NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_fields_pkey" PRIMARY KEY("tid","field","content_hash"),
	CONSTRAINT "thread_fields_field" CHECK ("thread_fields"."field" in ('subject', 'op_excerpt'))
);
--> statement-breakpoint
CREATE TABLE "title_classifications" (
	"tid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"classifier" text NOT NULL,
	"prompt_ver" text NOT NULL,
	"model" text NOT NULL,
	"p_claim" real NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "title_classifications_pkey" PRIMARY KEY("tid","content_hash","classifier","prompt_ver")
);
--> statement-breakpoint
CREATE TABLE "used_challenges" (
	"challenge" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_cards" (
	"uid" bigint PRIMARY KEY NOT NULL,
	"card" json NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card_changes" ADD CONSTRAINT "card_changes_version_table_versions_version_fk" FOREIGN KEY ("version") REFERENCES "public"."table_versions"("version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "classifications_classifier" ON "classifications" USING btree ("classifier","prompt_ver");--> statement-breakpoint
CREATE INDEX "model_requests_created_at" ON "model_requests" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "posts_tid" ON "posts" USING btree ("tid");--> statement-breakpoint
CREATE INDEX "posts_unpurged" ON "posts" USING btree ("first_seen") WHERE "posts"."own_text" is not null;