import type { NextConfig } from 'next';
import { MAX_UPLOAD_MB } from './upload-limits.ts';

const config: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  // Leave room for multipart headers and allow time for OCR.
  experimental: { proxyClientMaxBodySize: `${MAX_UPLOAD_MB + 1}mb`, proxyTimeout: 1_800_000 },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `http://127.0.0.1:${process.env.API_PORT || 3001}/api/:path*` }];
  },
};
export default config;
