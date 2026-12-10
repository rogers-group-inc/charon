-- Address book (ported from polaris; Charon rule 22(l)): contacts an automation
-- can route alerts to, each optionally responsible for a set of endpoints.

-- CreateTable
CREATE TABLE "contacts" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "description" TEXT,
    "origin" TEXT NOT NULL DEFAULT 'manual',
    "kind" TEXT NOT NULL DEFAULT 'person',
    "jobTitle" TEXT,
    "department" TEXT,
    "phone" TEXT,
    "assetCondition" JSONB,
    "assetIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "contacts_email_key" ON "contacts"("email");

-- CreateIndex
CREATE INDEX "contacts_origin_idx" ON "contacts"("origin");

-- Polaris serves the address book's substring search with pg_trgm GIN indexes
-- on lower(email) / lower(name). Charon does not install pg_trgm, and a
-- hand-curated table stays small, so the search is a plain ILIKE over the
-- (name, email) ordering; add the trigram indexes if a bulk source ever lands.
CREATE INDEX "contacts_name_email_idx" ON "contacts"("name", "email");
