import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { ConfigError, getConfig, makeApi, makeWriteApi, scrub, writeRequestId } from '../client.js';
import type { Api, WriteApi } from '../client.js';
import { VspcAuthError, VspcRateLimitError } from '../types.js';
import type { CallToolResult } from './types.js';
import { InputError, errorResult, missingConfigResult, redactSecrets, toUuid, untrustedResult } from './shared.js';

/**
 * Every tool is a row in a table: a name, typed parameters, and a `run`
 * function that calls fixed VSPC endpoints. No tool takes a free-form path,
 * filter or property name; every value is validated first.
 */

/**
 * `digits`: a positive whole number as text (no sign, no leading zero), e.g. an
 * ID in another system; a whole number is accepted and turned into text.
 * `object_list`: a list of objects whose fields are `fields` (strict, no others).
 */
export type ParamType = 'string' | 'int' | 'boolean' | 'uuid' | 'string_list' | 'digits' | 'object_list';

export interface ParamSpec {
  type: ParamType;
  description: string;
  required?: boolean;
  enum?: readonly string[];
  min?: number;
  max?: number;
  minItems?: number;
  maxItems?: number;
  maxLength?: number;
  /** object_list: the fields of each object. */
  fields?: Record<string, ParamSpec>;
  /** object_list: a field that must not repeat across the list. */
  uniqueBy?: string;
  /** Used when the caller leaves the parameter out. */
  default?: unknown;
}

const DIGITS = /^[1-9][0-9]*$/;

/**
 * - read: GET only. Goes in the host's read_tools; retried once after a short 429.
 * - write: changes something in VSPC or on a backup server: one POST, or for
 *   vspc_set_company_ids a checked batch of PATCHes. Goes in the host's
 *   write_tools, so every call is a proposal an administrator approves before
 *   it is sent. Writes are never retried.
 */
export type ToolKind = 'read' | 'write';

interface BaseSpec {
  name: string;
  description: string;
  params: Record<string, ParamSpec>;
  destructive?: boolean;
  /** A write that is safe to repeat (the same call again changes nothing more). Reads always are. */
  idempotent?: boolean;
}

export interface ReadSpec extends BaseSpec {
  kind: 'read';
  run: (args: Record<string, unknown>, api: Api) => Promise<unknown>;
}

export interface WriteSpec extends BaseSpec {
  kind: 'write';
  /**
   * A write sends only what the approved proposal names: one POST with no
   * lookups first, or (vspc_set_company_ids) a PATCH per listed item after a
   * GET that can only make it skip the item, never write something else.
   */
  run: (args: Record<string, unknown>, api: WriteApi) => Promise<unknown>;
}

export type ToolSpec = ReadSpec | WriteSpec;

function jsonSchemaFor(p: ParamSpec): Record<string, unknown> {
  const description = p.description;
  const dflt = p.default !== undefined ? { default: p.default } : {};
  switch (p.type) {
    case 'boolean':
      return { type: 'boolean', description, ...dflt };
    case 'int':
      return {
        type: 'integer',
        description,
        ...(p.min !== undefined ? { minimum: p.min } : {}),
        ...(p.max !== undefined ? { maximum: p.max } : {}),
        ...dflt,
      };
    case 'string_list':
      return {
        type: 'array',
        items: { type: 'string', ...(p.enum ? { enum: [...p.enum] } : {}) },
        description,
        ...(p.maxItems !== undefined ? { maxItems: p.maxItems } : {}),
        ...dflt,
      };
    case 'uuid':
      return { type: 'string', description, format: 'uuid' };
    case 'digits':
      return { type: 'string', description, pattern: DIGITS.source, ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}) };
    case 'object_list': {
      const fields = Object.entries(p.fields ?? {});
      const required = fields.filter(([, f]) => f.required).map(([k]) => k);
      return {
        type: 'array',
        description,
        items: {
          type: 'object',
          properties: Object.fromEntries(fields.map(([k, f]) => [k, jsonSchemaFor(f)])),
          ...(required.length ? { required } : {}),
          additionalProperties: false,
        },
        ...(p.minItems !== undefined ? { minItems: p.minItems } : {}),
        ...(p.maxItems !== undefined ? { maxItems: p.maxItems } : {}),
      };
    }
    default:
      return {
        type: 'string',
        description,
        ...(p.enum ? { enum: [...p.enum] } : {}),
        ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}),
        ...dflt,
      };
  }
}

export function buildTool(spec: ToolSpec): Tool {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const [key, p] of Object.entries(spec.params)) {
    properties[key] = jsonSchemaFor(p);
    if (p.required) required.push(key);
  }
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: {
      readOnlyHint: spec.kind === 'read',
      destructiveHint: spec.destructive === true,
      idempotentHint: spec.kind === 'read' || spec.idempotent === true,
      openWorldHint: true,
    },
  };
}

function convert(key: string, p: ParamSpec, value: unknown): unknown {
  switch (p.type) {
    case 'boolean':
      if (typeof value !== 'boolean') throw new InputError(`${key} must be true or false`);
      return value;
    case 'int': {
      const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isInteger(n)) throw new InputError(`${key} must be a whole number`);
      if (p.min !== undefined && n < p.min) throw new InputError(`${key} must be at least ${p.min}`);
      if (p.max !== undefined && n > p.max) throw new InputError(`${key} must be at most ${p.max}`);
      return n;
    }
    case 'uuid':
      return toUuid(value, key);
    case 'digits': {
      const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
      if (!DIGITS.test(s)) throw new InputError(`${key} must be a positive whole number written as digits (e.g. "1234")`);
      if (p.maxLength !== undefined && s.length > p.maxLength) throw new InputError(`${key} is longer than ${p.maxLength} characters`);
      return s;
    }
    case 'object_list': {
      if (!Array.isArray(value)) throw new InputError(`${key} must be a list`);
      if (value.length < (p.minItems ?? 1)) throw new InputError(`${key} must have at least ${p.minItems ?? 1} entries`);
      if (p.maxItems !== undefined && value.length > p.maxItems) throw new InputError(`${key} can have at most ${p.maxItems} entries`);
      const out = value.map((v, i) => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new InputError(`${key}[${i}] must be an object`);
        return validateFields(p.fields ?? {}, v as Record<string, unknown>, `${key}[${i}].`);
      });
      if (p.uniqueBy) {
        const seen = new Set<unknown>();
        out.forEach((o, i) => {
          const k = o[p.uniqueBy!];
          if (seen.has(k)) throw new InputError(`${key}[${i}].${p.uniqueBy} repeats ${String(k)}; give each one once`);
          seen.add(k);
        });
      }
      return out;
    }
    case 'string_list': {
      const list = typeof value === 'string' ? [value] : value;
      if (!Array.isArray(list) || list.length === 0) throw new InputError(`${key} must be a non-empty list`);
      if (p.maxItems !== undefined && list.length > p.maxItems) throw new InputError(`${key} can have at most ${p.maxItems} entries`);
      const out = list.map((v, i) => {
        if (typeof v !== 'string' || v.trim() === '') throw new InputError(`${key}[${i}] must be text`);
        const s = v.trim();
        if (p.enum) {
          const match = p.enum.find((e) => e.toLowerCase() === s.toLowerCase());
          if (!match) throw new InputError(`${key}[${i}] must be one of: ${p.enum.join(', ')}`);
          return match;
        }
        return s;
      });
      return [...new Set(out)];
    }
    default: {
      if (typeof value !== 'string') throw new InputError(`${key} must be text`);
      const s = value.trim();
      if (s === '') throw new InputError(`${key} must not be empty`);
      if (p.enum) {
        const match = p.enum.find((e) => e.toLowerCase() === s.toLowerCase());
        if (!match) throw new InputError(`${key} must be one of: ${p.enum.join(', ')}`);
        return match;
      }
      if (p.maxLength !== undefined && s.length > p.maxLength) throw new InputError(`${key} is longer than ${p.maxLength} characters`);
      return s;
    }
  }
}

/** Validates the arguments; returns them converted, with defaults filled in. Exported for tests. */
export function validateArgs(spec: ToolSpec, args: Record<string, unknown>): Record<string, unknown> {
  return validateFields(spec.params, args);
}

/** Validates an object against its fields; `prefix` names nested fields in messages (`items[2].`). */
function validateFields(params: Record<string, ParamSpec>, args: Record<string, unknown>, prefix = ''): Record<string, unknown> {
  for (const key of Object.keys(args)) {
    if (!(key in params)) throw new InputError(`Unknown parameter: ${prefix}${key}`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(params)) {
    const given = args[key];
    const raw = given === undefined || given === null ? p.default : given;
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
      if (p.required) throw new InputError(`${prefix}${key} is required`);
      continue;
    }
    out[key] = convert(`${prefix}${key}`, p, raw);
  }
  return out;
}

export async function runSpec(spec: ToolSpec, args: Record<string, unknown>): Promise<CallToolResult> {
  let config;
  try {
    config = getConfig();
  } catch (err) {
    if (err instanceof ConfigError) return errorResult(err.message);
    throw err;
  }
  if (!config) return missingConfigResult();
  try {
    const valid = validateArgs(spec, args);
    const out =
      spec.kind === 'read'
        ? await spec.run(valid, makeApi(config))
        : await spec.run(valid, makeWriteApi(config, writeRequestId(spec.name, valid)));
    // Every result carries text set in VSPC or on client systems, so every result is labelled as data.
    return untrustedResult(redactSecrets(out));
  } catch (err) {
    const message = scrub((err as Error).message, config);
    if (err instanceof VspcRateLimitError) {
      // Structured, so the MCP host's 429 cooldown and Claude can both read the wait.
      return errorResult(message, { error: 'rate_limited', retryAfterSeconds: err.retryAfterSeconds });
    }
    if (err instanceof VspcAuthError) return errorResult(message, { error: 'auth_failed', httpStatus: err.httpStatus });
    return errorResult(message);
  }
}
