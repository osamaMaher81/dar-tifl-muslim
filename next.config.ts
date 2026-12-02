import type {NextConfig} from 'next';

const config: NextConfig = {
    distDir: process.env.NEXT_DIST_DIR || '.next',
    output: 'standalone',
    poweredByHeader: false,
    experimental: {cpus: 2}
};
export default config;
