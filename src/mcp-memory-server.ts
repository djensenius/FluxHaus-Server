/**
 * Memory-only MCP server for /mcp/memory. Registers exactly two tools —
 * recall_personal_memory and save_personal_memory — and nothing else (no
 * resources or prompts). The Hindsight subject is taken only from the
 * authenticated identity resolved by the auth middleware, never from tool
 * arguments, headers or query parameters.
 *
 * Ineligible users (personal memory off, issuer not allowed, Hindsight or
 * SESSION_SECRET not configured) still see both tools, but every call returns
 * a clear refusal without contacting Hindsight. Eligibility is re-checked on
 * every call. Refusals, invalid input and backend failures set MCP `isError`.
 *
 * Never log memory content or queries here.
 */
// eslint-disable-next-line import/extensions
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { FluxHausServices } from './services';
import type { AuthenticatedUser } from './types/auth';
import {
  isPersonalMemoryEligible,
  RECALL_PERSONAL_MEMORY_DESCRIPTION,
  RECALL_PERSONAL_MEMORY_QUERY_DESCRIPTION,
  runPersonalMemoryTool,
  SAVE_PERSONAL_MEMORY_CONTENT_DESCRIPTION,
  SAVE_PERSONAL_MEMORY_DESCRIPTION,
} from './personal-memory';
import logger from './logger';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version } = require('../package.json');

const memoryLogger = logger.child({ subsystem: 'mcp-memory' });

export const MCP_MEMORY_TOOL_NAMES = ['recall_personal_memory', 'save_personal_memory'] as const;

export interface McpMemoryIdentity {
  sub: string;
  issuer?: string;
}

/** Only the validated identity fields are used; anything else is ignored. */
export function mcpMemoryIdentity(user: AuthenticatedUser): McpMemoryIdentity | null {
  if (!user.sub) return null;
  return { sub: user.sub, issuer: user.issuer };
}

export default function createMcpMemoryServer(
  services: Pick<FluxHausServices, 'hindsight'>,
  identity: McpMemoryIdentity,
): McpServer {
  const server = new McpServer(
    { name: 'fluxhaus-memory', version },
    { capabilities: { tools: {} } },
  );

  const run = async (name: string, args: Record<string, unknown>) => {
    const eligible = await isPersonalMemoryEligible(services, identity);
    memoryLogger.info({ tool: name, eligible }, 'MCP memory tool call');
    // Refusals, invalid input and backend failures are MCP errors; eligibility
    // alone is permission, not success.
    const { text, isError } = await runPersonalMemoryTool(name, args, services, identity.sub, eligible);
    return {
      content: [{ type: 'text' as const, text }],
      ...(isError ? { isError: true } : {}),
    };
  };

  server.tool(
    'recall_personal_memory',
    RECALL_PERSONAL_MEMORY_DESCRIPTION,
    { query: z.string().describe(RECALL_PERSONAL_MEMORY_QUERY_DESCRIPTION) },
    {
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    },
    async ({ query }) => run('recall_personal_memory', { query }),
  );

  server.tool(
    'save_personal_memory',
    SAVE_PERSONAL_MEMORY_DESCRIPTION,
    { content: z.string().describe(SAVE_PERSONAL_MEMORY_CONTENT_DESCRIPTION) },
    {
      readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
    },
    async ({ content }) => run('save_personal_memory', { content }),
  );

  return server;
}
