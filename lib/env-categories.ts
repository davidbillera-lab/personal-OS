// Suggests a category from the key NAME only. No function here may take a value.

export const CATEGORIES = [
  'Supabase',
  'Stripe',
  'AI models',
  'Google',
  'Vercel',
  'GitHub',
  'Email/SMS',
  'Marketplaces',
  'Database',
  'App settings',
  'Other',
] as const

export type Category = (typeof CATEGORIES)[number]

// Tested against the upper-cased name without NEXT_PUBLIC_. First match wins, so order matters.
const PATTERNS: [Category, RegExp][] = [
  ['Supabase', /SUPABASE/],
  ['Stripe', /STRIPE/],
  ['AI models', /ANTHROPIC|CLAUDE|CODEX|OPENAI|GEMINI|GENAI|GOOGLE_(GENERATIVE_)?AI(_|$)|OPENROUTER|PERPLEXITY|GROQ|MISTRAL|REPLICATE|ELEVENLABS|(^|_)(XAI|GROK|FAL)(_|$)/],
  ['Vercel', /^VERCEL(_|$)/],
  ['GitHub', /GITHUB|(^|_)GH_/],
  ['Email/SMS', /RESEND|SENDGRID|TWILIO|TELEGRAM|SMTP|MAILGUN|POSTMARK|MAILCHIMP|GMAIL/],
  ['Google', /GOOGLE|YOUTUBE|FIREBASE|RECAPTCHA|(^|_)(GCP|GCLOUD)(_|$)/],
  ['Email/SMS', /(^|_)(E?MAIL|SMS)(_|$)/],
  ['Marketplaces', /EBAY|ETSY|MERCARI|POSHMARK|APIFY|SHOPIFY|LIVEAUCTIONEERS|HIBID|AMAZON_(SP|SELLER)|(^|_)DOA(_|$)/],
  ['Database', /DATABASE|POSTGRES|REDIS|UPSTASH|MONGO|MYSQL|^PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|SSLMODE)$|(^|_)(PG|DB|KV)(_|$)|^DIRECT_URL$/],
  ['App settings', /^(NODE_ENV|PORT|HOST|HOSTNAME|TZ|DEBUG|CI|LOG_LEVEL|BASE|BASE_URL|ISSUER|PASSCODE|RESOURCE)$|(APP|SITE|BASE|API|CANONICAL|PUBLIC|REDIRECT|RESOURCE|CALLBACK)_(URL|URI)$|^(ENABLE|DISABLE|FEATURE|MC|MCP|OAUTH|DISPATCHER|EXECUTOR|CLOUD_BUILD)_|_ENABLED$|SESSION|COOKIE|CRON|ENCRYPTION|JWT|AUTH_SECRET|WEBHOOK_SECRET|OWNER|ADMIN/],
]

export function suggestCategory(name: string): Category {
  const bare = name.trim().toUpperCase().replace(/^NEXT_PUBLIC_/, '')
  return PATTERNS.find(([, pattern]) => pattern.test(bare))?.[0] ?? 'Other'
}

export const isPublicName = (name: string): boolean => name.startsWith('NEXT_PUBLIC_')
