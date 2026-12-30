import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { ESTATE_READ_SPECS } from './estate.js';
import { READ_SPECS } from './read.js';
import { WRITE_SPECS } from './write.js';
import { buildTool, runSpec } from './spec.js';
import type { ToolSpec } from './spec.js';
import type { CallToolResult } from './types.js';
import { errorResult } from './shared.js';
import { logger } from '../utils/logger.js';

export const ALL_SPECS: ToolSpec[] = [...READ_SPECS, ...ESTATE_READ_SPECS, ...WRITE_SPECS];

/** Every tool this server has. What a client is shown is enabledTools(). */
export const ALL_TOOLS: Tool[] = ALL_SPECS.map(buildTool);

/** For the MCP host's `read_tools`. */
export const READ_TOOL_NAMES: readonly string[] = ALL_SPECS.filter((s) => s.kind === 'read').map((s) => s.name);

/** For the MCP host's `write_tools`: every call is an approval-gated proposal. */
export const WRITE_TOOL_NAMES: readonly string[] = ALL_SPECS.filter((s) => s.kind === 'write').map((s) => s.name);

/**
 * VSPC_ENABLE_WRITES: whether the write tools exist for this process. Not set
 * (or empty), true, 1, yes or on: they do, as before the switch was added.
 * false, 0, no or off: they are not listed and a call to one is refused, so a
 * service meant to be read-only does not depend on its key or on the MCP host
 * to stay that way. Any other value also turns them off (a mistyped "false"
 * must not leave writes on).
 */
export function writesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.VSPC_ENABLE_WRITES ?? '').trim().toLowerCase();
  if (raw === '' || ['true', '1', 'yes', 'on'].includes(raw)) return true;
  if (!['false', '0', 'no', 'off'].includes(raw)) {
    logger.warn('VSPC_ENABLE_WRITES is not a true or false value; write tools are disabled');
  }
  return false;
}

/** The tools a client is shown: every read tool, and the write tools unless VSPC_ENABLE_WRITES turns them off. */
export function enabledTools(env: Record<string, string | undefined> = process.env): Tool[] {
  if (writesEnabled(env)) return ALL_TOOLS;
  return ALL_TOOLS.filter((t) => !WRITE_TOOL_NAMES.includes(t.name));
}

const SPEC_BY_NAME = new Map(ALL_SPECS.map((s) => [s.name, s]));

export async function dispatchToolCall(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  if (spec.kind === 'write' && !writesEnabled()) {
    return errorResult(`${name} is a write tool, and write tools are disabled on this server (VSPC_ENABLE_WRITES). Nothing was sent to VSPC.`, {
      error: 'writes_disabled',
    });
  }
  return runSpec(spec, args);
}
