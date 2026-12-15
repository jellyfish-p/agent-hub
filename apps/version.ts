import { createRequire } from 'node:module';

// Both the CLI and MCP run from dist/apps in the checkout and the npm package.
export const version: string = createRequire(import.meta.url)('../../package.json').version;
