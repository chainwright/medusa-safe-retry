import { Migration } from "@medusajs/framework/mikro-orm/migrations"

export class Migration20261229190000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table if exists "retry_record" add column if not exists "path" text null, add column if not exists "tracked" boolean not null default false, add column if not exists "outcome" text null, add column if not exists "closed_at" timestamptz null;`)
    this.addSql(`create table if not exists "retry_change" ("id" bigserial primary key, "record_id" text not null, "claim" text not null, "changes" jsonb not null, "created_at" timestamptz not null default now());`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_retry_change_record_id" ON "retry_change" ("record_id");`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "retry_change";`)
    this.addSql(`alter table if exists "retry_record" drop column if exists "path", drop column if exists "tracked", drop column if exists "outcome", drop column if exists "closed_at";`)
  }
}
