-- Repair migration history without rewriting migrations or rebuilding existing tables.
-- Some installations already have these objects from prisma db push.
BEGIN;
SET LOCAL search_path = pg_catalog, public;

-- Exact Prisma catalog diff also identified these nullable room defaults.
ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS "floorTexture" text DEFAULT 'floor-wood-oak',
  ADD COLUMN IF NOT EXISTS "wallTexture" text DEFAULT 'wall-plaster-white';

DO $migration$
DECLARE
  labels text[];
  spec record;
  actual text[];
BEGIN
  IF to_regtype('public."ListingStatus"') IS NULL THEN
    CREATE TYPE public."ListingStatus" AS ENUM ('ACTIVE', 'SOLD', 'CANCELLED');
  END IF;
  SELECT array_agg(enumlabel::text ORDER BY enumsortorder) INTO labels
  FROM pg_enum WHERE enumtypid = 'public."ListingStatus"'::regtype;
  IF labels IS DISTINCT FROM ARRAY['ACTIVE', 'SOLD', 'CANCELLED'] THEN
    RAISE EXCEPTION 'Existing ListingStatus does not match Prisma; refusing migration';
  END IF;

  IF to_regclass('public.direct_messages') IS NULL THEN
    CREATE TABLE public.direct_messages (
      id text NOT NULL,
      "senderId" text NOT NULL,
      "receiverId" text NOT NULL,
      content text NOT NULL,
      read boolean NOT NULL DEFAULT false,
      "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT direct_messages_pkey PRIMARY KEY (id),
      CONSTRAINT "direct_messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES public.users(id) ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "direct_messages_receiverId_fkey" FOREIGN KEY ("receiverId") REFERENCES public.users(id) ON DELETE CASCADE ON UPDATE CASCADE
    );
    CREATE INDEX "direct_messages_receiverId_read_idx" ON public.direct_messages ("receiverId", read);
    CREATE INDEX "direct_messages_senderId_receiverId_idx" ON public.direct_messages ("senderId", "receiverId");
    ALTER TABLE public.direct_messages ENABLE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.marketplace_listings') IS NULL THEN
    CREATE TABLE public.marketplace_listings (
      id text NOT NULL,
      "sellerId" text NOT NULL,
      "itemId" text NOT NULL,
      "priceCoins" integer NOT NULL,
      status public."ListingStatus" NOT NULL DEFAULT 'ACTIVE',
      "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "purchasedAt" timestamp(3),
      "buyerId" text,
      CONSTRAINT marketplace_listings_pkey PRIMARY KEY (id),
      CONSTRAINT "marketplace_listings_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES public.users(id) ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "marketplace_listings_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES public.items(id) ON DELETE RESTRICT ON UPDATE CASCADE
    );
    CREATE INDEX "marketplace_listings_status_createdAt_idx" ON public.marketplace_listings (status, "createdAt");
    CREATE INDEX "marketplace_listings_sellerId_idx" ON public.marketplace_listings ("sellerId");
    ALTER TABLE public.marketplace_listings ENABLE ROW LEVEL SECURITY;
  END IF;

  -- An existing object is not proof of compatibility. Verify the whole pair
  -- in the same transaction. Never silently modify an existing table's data,
  -- defaults, grants, policies, or RLS flags.
  FOR spec IN SELECT * FROM (VALUES
    ('public.direct_messages'::regclass, ARRAY[
      'content:text:required:', 'createdAt:timestamp(3) without time zone:required:CURRENT_TIMESTAMP',
      'id:text:required:', 'read:boolean:required:false', 'receiverId:text:required:', 'senderId:text:required:'
    ], ARRAY[
      'FOREIGN KEY ("receiverId") REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
      'FOREIGN KEY ("senderId") REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE', 'PRIMARY KEY (id)'
    ], ARRAY['receiverId,read', 'senderId,receiverId']),
    ('public.marketplace_listings'::regclass, ARRAY[
      'buyerId:text:optional:', 'createdAt:timestamp(3) without time zone:required:CURRENT_TIMESTAMP',
      'id:text:required:', 'itemId:text:required:', 'priceCoins:integer:required:',
      'purchasedAt:timestamp(3) without time zone:optional:', 'sellerId:text:required:',
      'status:"ListingStatus":required:''ACTIVE''::"ListingStatus"'
    ], ARRAY[
      'FOREIGN KEY ("itemId") REFERENCES items(id) ON UPDATE CASCADE ON DELETE RESTRICT',
      'FOREIGN KEY ("sellerId") REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE', 'PRIMARY KEY (id)'
    ], ARRAY['sellerId','status,createdAt'])
  ) AS expected(relation, columns, constraints, index_keys)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = spec.relation AND relkind = 'r') THEN
      RAISE EXCEPTION 'Existing % is not an ordinary table; refusing migration', spec.relation;
    END IF;
    SELECT array_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' ||
      CASE WHEN a.attnotnull THEN 'required:' ELSE 'optional:' END ||
      coalesce(pg_get_expr(d.adbin, d.adrelid), '') ORDER BY a.attname COLLATE "C")
    INTO actual FROM pg_attribute a LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
    WHERE a.attrelid = spec.relation AND a.attnum > 0 AND NOT a.attisdropped;
    IF actual IS DISTINCT FROM spec.columns THEN
      RAISE EXCEPTION 'Existing % columns differ from Prisma; refusing migration', spec.relation;
    END IF;
    SELECT array_agg(pg_get_constraintdef(oid) ORDER BY pg_get_constraintdef(oid) COLLATE "C")
      INTO actual FROM pg_constraint WHERE conrelid = spec.relation AND contype IN ('p','f') AND convalidated;
    IF actual IS DISTINCT FROM spec.constraints THEN
      RAISE EXCEPTION 'Existing % primary/foreign keys differ from Prisma; refusing migration', spec.relation;
    END IF;
    SELECT array_agg(keys ORDER BY keys COLLATE "C") INTO actual FROM (
      SELECT string_agg(a.attname, ',' ORDER BY k.ordinality) AS keys
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_am am ON am.oid = ic.relam AND am.amname = 'btree'
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ordinality)
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = spec.relation AND i.indisvalid AND i.indisready AND NOT i.indisunique
        AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts = i.indnatts
      GROUP BY i.indexrelid
    ) indexes;
    IF NOT coalesce(spec.index_keys <@ actual, false) THEN
      RAISE EXCEPTION 'Existing % indexes differ from Prisma; refusing migration', spec.relation;
    END IF;
  END LOOP;
END;
$migration$;
COMMIT;
