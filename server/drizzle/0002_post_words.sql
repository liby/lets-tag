CREATE TABLE "post_words" (
	"pid" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"uid" bigint NOT NULL,
	"vocabulary_ver" text NOT NULL,
	"words" json NOT NULL,
	CONSTRAINT "post_words_pid_content_hash_pk" PRIMARY KEY("pid","content_hash")
);
--> statement-breakpoint
CREATE INDEX "post_words_uid" ON "post_words" USING btree ("uid");