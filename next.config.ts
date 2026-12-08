import type { NextConfig } from "next"
import { withEve } from "eve/next"
import packageJson from "./package.json"

const nextConfig: NextConfig = {
    reactCompiler: true,
    env: {
        APP_VERSION: packageJson.version,
    },
    // No productionBrowserSourceMaps: the proxy does not gate /_next/static, so public
    // source maps would let anyone read the client source without the demo password.
}

// The Chat agent in agent/ runs as its own service beside Next.js; withEve starts it
// with `next dev`, builds it with `next build`, and routes /eve/v1/* to it.
export default withEve(nextConfig)
