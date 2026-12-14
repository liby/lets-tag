ALTER TABLE "user_names" ADD COLUMN "observed_at" timestamp with time zone[] DEFAULT array[now()] NOT NULL;
--> statement-breakpoint
-- Earlier rows only establish that every observer saw the name at or after first_seen.
UPDATE "user_names" SET "observed_at" = array_fill("first_seen", ARRAY[cardinality("observers")]);
