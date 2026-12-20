-- Every real sale a lookup found, before the word and price filters, so callers
-- can pick the same-item sales themselves (ebay-sold-comps v14). Null on older rows.
ALTER TABLE public.ebay_sold_comps ADD COLUMN IF NOT EXISTS candidates jsonb;
