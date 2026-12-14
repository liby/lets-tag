CREATE TABLE "user_names" (
	"uid" bigint NOT NULL,
	"name" text NOT NULL,
	"observers" text[] NOT NULL,
	"observed_at" timestamp with time zone[] DEFAULT array[now()] NOT NULL,
	"verified_at" timestamp with time zone,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_names_pkey" PRIMARY KEY("uid","name")
);
--> statement-breakpoint
DROP TABLE "card_changes";
