// Forbidden-string snapshot enforcing Brand Rule #2.
//
// Every string that ends up on a user-facing or marketplace-facing surface
// must stay free of:
//   - file paths (`lib/`, `app/`, `supabase/`)
//   - TypeScript / runtime identifiers (`getEffectiveLimits`, `hashApiKey`,
//     `TRIAL_CAP_REACHED`)
//   - story IDs (`VRT-`)
//   - implementation prose (`Supabase`, `PostgREST`, `Cloudflare Worker`,
//     `JSON-RPC`)
//
// Surfaces covered:
//   - manifest.json: top-level description, every tool entry description,
//     auth.obtain_url string is exempt (it is a URL by design).
//   - src/tools/*.ts Tool.description fields (everything in TOOLS[].description).
//
// Also enforces order + size invariants:
//   - manifest.json.tools length === 6 and names + order match TOOLS[].
//   - Every TOOLS[].requiresAuth matches the manifest entry.

import { describe, expect, it } from 'vitest';
import { TOOLS, type Tool } from '../src/tools';
import { TOOL_ROUTES } from '../src/upstream';
import manifest from '../manifest.json';

const FORBIDDEN_SUBSTRINGS: ReadonlyArray<string> = [
  // File paths
  'lib/',
  'app/',
  'supabase/',
  // TS / runtime identifiers
  'getEffectiveLimits',
  'hashApiKey',
  'TRIAL_CAP_REACHED',
  // Story IDs
  'VRT-',
  // Implementation prose
  'Supabase',
  'PostgREST',
  'Cloudflare Worker',
  'JSON-RPC',
];

function assertCleanDescription(surface: string, value: string): void {
  for (const token of FORBIDDEN_SUBSTRINGS) {
    expect(value, `${surface} contains forbidden token "${token}"`).not.toContain(token);
  }
}

describe('Brand Rule #2: manifest.json descriptions stay free of implementation surface', () => {
  it('top-level manifest description is clean', () => {
    assertCleanDescription('manifest.description', manifest.description);
  });

  it('every manifest tool description is clean', () => {
    for (const t of manifest.tools) {
      assertCleanDescription(`manifest.tools[${t.name}].description`, t.description);
    }
  });
});

describe('Brand Rule #2: src/tools/*.ts descriptions stay free of implementation surface', () => {
  it('every TOOLS[].description is clean', () => {
    for (const t of TOOLS) {
      assertCleanDescription(`TOOLS[${t.name}].description`, t.description);
    }
  });

  it('every TOOLS[].inputSchema property description is also clean', () => {
    for (const t of TOOLS) {
      const schema = t.inputSchema as { properties?: Record<string, { description?: string }> };
      for (const [propName, prop] of Object.entries(schema.properties ?? {})) {
        if (typeof prop.description === 'string') {
          assertCleanDescription(`TOOLS[${t.name}].inputSchema.${propName}.description`, prop.description);
        }
      }
    }
  });
});

// The score is a RISK score: higher is worse. "Integrity score" says the
// opposite, and a caller that reads it that way treats a high score as safe.
describe('verity-score is described as a risk score', () => {
  const tool = TOOLS.find((t) => t.name === 'verity-score')!;
  const entry = manifest.tools.find((t) => t.name === 'verity-score')!;

  it.each([
    ['tools/list', tool.description],
    ['manifest.json', entry.description],
  ])('%s says manipulation risk and which way the score points', (_surface, text) => {
    expect(text).toContain('manipulation-risk score');
    expect(text).toContain('Higher means more risk.');
    expect(text).not.toMatch(/integrity/i);
  });

  it('subject offers a ticker or a company name, not a topic', () => {
    const { subject } = (tool.inputSchema as { properties: { subject: { description: string } } }).properties;
    expect(subject.description).toBe('Ticker symbol or company name to score. Examples: NVDA, GameStop.');
  });
});

describe('Marketplace schema invariants (manifest <-> TOOLS parity)', () => {
  it('manifest.tools and TOOLS have the same 7 names in the same order', () => {
    const manifestNames = manifest.tools.map((t) => t.name);
    const codeNames = TOOLS.map((t) => t.name);
    expect(manifestNames).toEqual(codeNames);
    expect(manifestNames).toHaveLength(7);
  });

  it('manifest.tools[].requires_auth matches TOOLS[].requiresAuth', () => {
    const codeMap = new Map<string, boolean>(TOOLS.map((t) => [t.name, t.requiresAuth] as const));
    for (const t of manifest.tools) {
      expect(codeMap.get(t.name), `${t.name} requires_auth`).toBe(t.requires_auth);
    }
  });

  it('manifest.auth.anonymous_tools matches the !requiresAuth tools in TOOLS', () => {
    const codeAnon = TOOLS.filter((t) => !t.requiresAuth).map((t) => t.name).sort();
    const manifestAnon = [...manifest.auth.anonymous_tools].sort();
    expect(manifestAnon).toEqual(codeAnon);
  });

  it('manifest.mcp_spec_version matches src/mcp.ts PROTOCOL_VERSION', async () => {
    const mcp = await import('../src/mcp');
    expect(manifest.mcp_spec_version).toBe(mcp.PROTOCOL_VERSION);
  });

  // Parity between TOOLS (registry consumed by tools/list) and TOOL_ROUTES
  // (dispatch table consumed by proxyToolCall). 3-lens convergent finding:
  // a future contributor adding a tool to only one of the two would compile
  // clean today and silently break dispatch at runtime. This test makes the
  // drift a unit-test failure.
  it('TOOLS names match TOOL_ROUTES keys (registry-dispatch parity)', () => {
    const codeNames = TOOLS.map((t) => t.name).sort();
    const routeNames = Object.keys(TOOL_ROUTES).sort();
    expect(codeNames).toEqual(routeNames);
  });

  it('each TOOLS[].upstreamPath matches the corresponding TOOL_ROUTES entry', () => {
    for (const t of TOOLS) {
      // Cast through Record because TOOL_ROUTES is the satisfies-narrowed
      // literal whose keys are not `string`. The test is the cross-check.
      const route = (TOOL_ROUTES as Readonly<Record<string, string>>)[t.name];
      expect(t.upstreamPath, `${t.name} upstreamPath`).toBe(route);
    }
  });
});

describe('Tool inputSchema invariants (Brand Rule #2 + marketplace contract)', () => {
  it('every inputSchema declares type=object, additionalProperties=false, and a required array', () => {
    for (const t of TOOLS) {
      const schema = t.inputSchema as unknown as {
        type?: string;
        properties?: Record<string, unknown>;
        required?: readonly string[];
        additionalProperties?: boolean;
      };
      expect(schema.type, `${t.name}.inputSchema.type`).toBe('object');
      expect(schema.additionalProperties, `${t.name}.inputSchema.additionalProperties`).toBe(false);
      expect(Array.isArray(schema.required), `${t.name}.inputSchema.required`).toBe(true);
      expect(schema.properties, `${t.name}.inputSchema.properties`).toBeTruthy();
    }
  });

  it('inputSchema.required snapshot for marketplace stability', () => {
    // Marketplace consumers may build forms or argument validators off the
    // required arrays. Pinning these prevents silent regressions when a
    // future PR makes a previously-required field optional or vice versa.
    const snapshot = TOOLS.map((t) => [
      t.name,
      (t.inputSchema as { required: readonly string[] }).required,
    ]);
    expect(snapshot).toEqual([
      ['coordination-heat', ['subject']],
      ['verity-score', ['subject']],
      ['morning-brief', ['watchlist']],
      ['verity-scan', ['subject']],
      ['cross-check-alert', ['claim']],
      ['disinfo-alert', ['subject', 'severity_threshold']],
      ['notification-prefs', ['action']],
    ]);
  });

  // VRT-160: assert outputSchema is present on the 3 tools whose upstream
  // response shape gained a `status` discriminator in VRT-159. The other 3
  // tools may add outputSchema later; absence is intentional today.
  // The TOOLS literal type is narrowed by `as const satisfies` so each
  // element's type does not include the optional outputSchema field. Widen
  // to Tool[] for the regression-guard assertions below.
  const ALL_TOOLS: ReadonlyArray<Tool> = TOOLS as ReadonlyArray<Tool>;

  it('outputSchema present on verity-score, verity-scan, morning-brief (VRT-160)', () => {
    const withOutputSchema = ALL_TOOLS.filter((t) => t.outputSchema !== undefined).map((t) => t.name);
    expect([...withOutputSchema].sort()).toEqual(['morning-brief', 'verity-scan', 'verity-score']);
  });

  it("verity-score outputSchema describes a discriminated union on status (VRT-160)", () => {
    const t = ALL_TOOLS.find((x) => x.name === 'verity-score');
    expect(t?.outputSchema).toBeDefined();
    const schema = t!.outputSchema as {
      oneOf: ReadonlyArray<{ properties: { status: { enum: ReadonlyArray<string> } } }>;
    };
    expect(schema.oneOf).toHaveLength(2);
    const statusValues = schema.oneOf.map((b) => b.properties.status.enum[0]).sort();
    expect(statusValues).toEqual(['insufficient_data', 'ok']);
  });

  it("verity-scan + morning-brief outputSchema require status:'ok' (VRT-160)", () => {
    for (const name of ['verity-scan', 'morning-brief'] as const) {
      const t = ALL_TOOLS.find((x) => x.name === name);
      expect(t?.outputSchema).toBeDefined();
      const schema = t!.outputSchema as {
        properties: { status: { enum: ReadonlyArray<string> } };
        required: ReadonlyArray<string>;
      };
      expect([...schema.properties.status.enum]).toEqual(['ok']);
      expect(schema.required).toContain('status');
    }
  });
});

describe('verity-scan declares the two fields that qualify its clean list', () => {
  const tool: Tool | undefined = TOOLS.find((t) => t.name === 'verity-scan');
  const schema = tool?.outputSchema as { properties: Record<string, unknown>; required: string[]; additionalProperties?: unknown };

  it('insufficient_data is a list of strings, truncated a boolean', () => {
    expect(schema.properties['insufficient_data']).toEqual({ type: 'array', items: { type: 'string' } });
    expect(schema.properties['truncated']).toEqual({ type: 'boolean' });
  });

  it('neither is required, and unknown fields stay allowed, so an older answer stays valid', () => {
    expect(schema.required).toContain('clean');
    expect(schema.required).not.toContain('insufficient_data');
    expect(schema.required).not.toContain('truncated');
    expect(schema.additionalProperties).toBeUndefined();
  });
});
