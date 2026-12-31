import { describe, expect, it } from 'vitest'
import { CATEGORIES, isPublicName, suggestCategory, type Category } from '../lib/env-categories'

const EXPECTED: Record<Category, string[]> = {
  Supabase: ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_DB_URL', 'MC_SUPABASE_URL'],
  Stripe: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY'],
  'AI models': ['ANTHROPIC_API_KEY', 'CLOUD_BUILD_ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_AI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'XAI_API_KEY', 'CLAUDE_BIN'],
  Google: ['GOOGLE_OAUTH_CLIENT_ID', 'NEXT_PUBLIC_GOOGLE_MAPS_API_KEY', 'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'FIREBASE_PROJECT_ID'],
  Vercel: ['VERCEL_TOKEN', 'VERCEL_PROJECT', 'VERCEL_GITHUB_REPO', 'VERCEL_SCOPE'],
  GitHub: ['GITHUB_PAT', 'GH_TOKEN', 'GITHUB_WEBHOOK_SECRET', 'CLOUD_BUILD_GITHUB_TOKEN'],
  'Email/SMS': ['RESEND_API_KEY', 'SENDGRID_API_KEY', 'TWILIO_AUTH_TOKEN', 'TELEGRAM_BOT_TOKEN', 'SMTP_HOST', 'GMAIL_APP_PASSWORD', 'ALERT_EMAIL', 'EMAIL_FROM'],
  Marketplaces: ['EBAY_CLIENT_ID', 'ETSY_API_KEY', 'MERCARI_SESSION', 'POSHMARK_PASSWORD', 'APIFY_TOKEN', 'DOA_USERNAME'],
  Database: ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL', 'PGHOST', 'PGPASSWORD', 'PG_POOL_SIZE', 'REDIS_URL', 'KV_REST_API_URL', 'MC_TEST_PG_URL', 'DB_PASSWORD'],
  'App settings': ['NODE_ENV', 'PORT', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_SITE_URL', 'CRON_SECRET', 'CREDENTIAL_ENCRYPTION_KEY', 'JWT_SECRET', 'MC_OWNER_USER_ID', 'MCP_API_KEY', 'OAUTH_CONSENT_PASSCODE', 'CLOUD_BUILD_ENABLED', 'DISPATCHER_POLL_MS', 'ENABLE_BETA'],
  Other: ['UPGRADE_PLAN', 'PAGE_SIZE', 'SOMETHING_ELSE', 'PGP_PASSPHRASE', 'FALLBACK_REGION'],
}

describe('suggestCategory', () => {
  it.each(Object.entries(EXPECTED))('%s', (category, names) => {
    for (const name of names) expect(suggestCategory(name), name).toBe(category)
  })

  it('has one case list per category, in the spec order', () => {
    expect([...CATEGORIES].sort()).toEqual(Object.keys(EXPECTED).sort())
    expect(CATEGORIES.at(-1)).toBe('Other')
  })

  it('ignores case', () => {
    expect(suggestCategory('stripe_key')).toBe('Stripe')
  })
})

describe('isPublicName', () => {
  it('is only the NEXT_PUBLIC_ prefix', () => {
    expect(isPublicName('NEXT_PUBLIC_SUPABASE_URL')).toBe(true)
    expect(isPublicName('PUBLIC_URL')).toBe(false)
    expect(isPublicName('MY_NEXT_PUBLIC_KEY')).toBe(false)
  })
})
