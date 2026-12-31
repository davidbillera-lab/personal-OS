import type { NextConfig } from "next";
import path from "path";
import { assertSandboxStart, assertSandboxUrl } from "./scripts/lib/sandbox-guard.mjs";

// Next loads the env files, then this file, in both `next build` and `next start`.
assertSandboxUrl(process.env.MC_SANDBOX, process.env.NEXT_PUBLIC_SUPABASE_URL);
assertSandboxStart(process.env.MC_SANDBOX, process.env.MC_SANDBOX_RUNNER);

const nextConfig: NextConfig = {
  // Server action arguments carry pasted secrets; the dev terminal would print them.
  logging: { serverFunctions: false },
  turbopack: {
    root: path.resolve(__dirname),
  },
};

export default nextConfig;
