import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** The name this program gives to Chamade. */
export const IDENTITY = { name: 'chamade-mcp', version };

/** What went wrong, in a sentence for whoever reads the agent's screen. */
export function reason(error) {
  if (error.status) return `Chamade answered with HTTP ${error.status}.`;
  if (error.cause?.code) return `Chamade could not be reached (${error.cause.code}).`;
  return error.data?.reason ? `${error.message}: ${error.data.reason}` : error.message;
}
