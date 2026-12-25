-- Enforce global slug uniqueness across tenants to prevent cross-tenant
-- webhook ingestion hijack on POST /webhooks/:sourceSlug.
ALTER TABLE "sources" ADD CONSTRAINT "sources_slug_unique" UNIQUE("slug");
