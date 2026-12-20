-- The comps cache was created by hand in production and never recorded here, so
-- create it (as it exists there) for fresh databases before adding to it.
CREATE TABLE IF NOT EXISTS public.ebay_sold_comps (
  query_norm   text PRIMARY KEY,
  avg_price    numeric,
  median_price numeric,
  sample_count integer,
  listings     jsonb,
  data_source  text DEFAULT 'ebay_sold',
  scraped_at   timestamptz DEFAULT now()
);
ALTER TABLE public.ebay_sold_comps ENABLE ROW LEVEL SECURITY;

-- Every real sale a lookup found, before the word and price filters, so callers
-- can pick the same-item sales themselves (ebay-sold-comps v14). Null on older rows.
ALTER TABLE public.ebay_sold_comps ADD COLUMN IF NOT EXISTS candidates jsonb;
