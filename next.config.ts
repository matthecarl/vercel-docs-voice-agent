import type { NextConfig } from "next"
import packageJson from "./package.json"

const nextConfig: NextConfig = {
    reactCompiler: true,
    env: {
        APP_VERSION: packageJson.version,
    },
    // No productionBrowserSourceMaps: the proxy does not gate /_next/static, so public
    // source maps would let anyone read the client source without the demo password.
}

export default nextConfig
