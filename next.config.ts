import type { NextConfig } from 'next';

const config: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  // Leave room for multipart overhead above the API's 150 MiB file limit, and allow long-running OCR.
  experimental: { proxyClientMaxBodySize: '155mb', proxyTimeout: 1_800_000 },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `http://127.0.0.1:${process.env.API_PORT || 3001}/api/:path*` }];
  },
};
export default config;
