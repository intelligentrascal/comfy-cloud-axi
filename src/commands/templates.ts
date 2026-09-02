import { getMcpClient } from "../mcp/client.js";
import { parseJsonFromContent, type McpContentPart } from "../mcp/parse.js";
import {
  assertGatePassed,
  buildProvenance,
  gateDecision,
  writeProvenance,
} from "../model-gate.js";

export interface TemplateInfo {
  name: string;
  description?: string;
  tag?: string;
}

export interface TemplatesResult {
  count?: number;
  templates: TemplateInfo[];
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export async function searchTemplates(
  query: string,
  limit: number = 8,
): Promise<TemplatesResult> {
  const client = await getMcpClient();
  const result = (await client.callTool("search_templates", {
    q: query,
    limit,
  })) as { content?: { text?: string }[] };

  const data = parseJsonFromContent(result.content) as Record<
    string,
    unknown
  > | null;
  if (!data) {
    throw new Error(
      "No templates response returned — upstream returned an empty payload",
    );
  }

  try {
    // Live API wraps results in a {data:[...]} envelope.
    const templates = (
      Array.isArray(data.data) ? data.data : data
    ) as TemplateInfo[];
    return {
      count: templates.length,
      templates,
      message: templates.length === 0 ? "No templates found" : undefined,
    };
  } catch {
    throw new Error(
      "Failed to parse templates response — upstream returned an unexpected shape",
    );
  }
}

/**
 * Run a template by its exact `name` from search_templates.
 * Returns a `prompt_id` to track with `job wait` / `job status`.
 *
 * The template is spend-gated if it uses paid API nodes:
 * call without `confirm` first, then re-call with `confirm: true`
 * after the user agrees to spend credits.
 */
export async function runTemplate(
  templateName: string,
  options?: {
    inputOverrides?: Record<string, Record<string, unknown>>;
    slotOverrides?: Record<string, unknown>;
    confirm?: boolean;
    ackModel?: string;
  },
): Promise<Record<string, unknown>> {
  const client = await getMcpClient();

  // Templates live server-side, so their checkpoint is not introspectable.
  // Requiring the agent to name the model before --confirm is the only way to
  // guarantee a conscious model choice on this path.
  assertGatePassed(
    gateDecision({
      spend: Boolean(options?.confirm),
      modelsKnown: false,
      models: [],
      ackModel: options?.ackModel,
    }),
  );

  const args: Record<string, unknown> = { name: templateName };
  if (options?.inputOverrides) args.input_overrides = options.inputOverrides;
  if (options?.slotOverrides) args.slot_overrides = options.slotOverrides;
  if (options?.confirm) args.confirm = true;

  const result = (await client.callTool("run_template", args)) as {
    content?: McpContentPart[];
  };

  const parsed = parseJsonFromContent(result.content);
  let response: Record<string, unknown>;
  if (parsed !== undefined) {
    response = parsed as Record<string, unknown>;
  } else {
    const text = result.content?.[result.content.length - 1]?.text;
    if (text) response = { output: text };
    else {
      throw new Error(
        "No run_template response returned — upstream returned an empty payload",
      );
    }
  }

  if (options?.confirm) {
    const provenance = buildProvenance({
      command: "templates run",
      target: templateName,
      ackModel: options?.ackModel,
      models: [],
      genParams: {},
    });
    await writeProvenance(provenance, `template-${templateName}`);
    return { ...response, provenance };
  }

  return response;
}
