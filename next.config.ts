import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  // Server action arguments carry pasted secrets; the dev terminal would print them.
  logging: { serverFunctions: false },
  turbopack: {
    root: path.resolve(__dirname),
  },
};

export default nextConfig;
