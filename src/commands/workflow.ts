import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { getMcpClient } from "../mcp/client.js";
import { parseJsonFromContent } from "../mcp/parse.js";
import {
  applyCheckpointOverride,
  assertGatePassed,
  buildProvenance,
  extractGenParams,
  extractModelsFromWorkflow,
  gateDecision,
  writeProvenance,
  type ExtractedModel,
  type GenParams,
  type Provenance,
} from "../model-gate.js";

export interface WorkflowSubmission {
  prompt_id: string;
  [key: string]: unknown;
}

export interface SubmitWorkflowResult extends WorkflowSubmission {
  models: ExtractedModel[];
  gen_params: GenParams;
  provenance: Provenance;
}

export async function submitWorkflow(
  filePath: string,
  options?: { checkpoint?: string; ackModel?: string },
): Promise<SubmitWorkflowResult> {
  const client = await getMcpClient();
  const raw = await readFile(filePath, "utf-8");
  let workflow: Record<string, unknown>;
  try {
    workflow = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`Invalid workflow JSON in ${filePath}: could not parse`);
  }

  const models = extractModelsFromWorkflow(workflow);
  const genParams = extractGenParams(workflow);

  // Submitting a workflow can spend credits, so the model must be named first.
  assertGatePassed(
    gateDecision({
      spend: true,
      modelsKnown: true,
      models,
      ackModel: options?.ackModel,
      checkpoint: options?.checkpoint,
    }),
  );

  if (options?.checkpoint)
    applyCheckpointOverride(workflow, options.checkpoint);

  const result = (await client.callTool("submit_workflow", {
    workflow,
  })) as { content?: { text?: string }[] };

  let submission: WorkflowSubmission;
  if (result.content?.[0]?.text) {
    try {
      submission = JSON.parse(result.content[0].text) as WorkflowSubmission;
    } catch {
      submission = { prompt_id: result.content[0].text };
    }
  } else {
    throw new Error("No prompt_id returned from workflow submission");
  }

  const provenance = buildProvenance({
    command: "workflow submit",
    target: filePath,
    ackModel: options?.ackModel,
    checkpoint: options?.checkpoint,
    models,
    genParams,
  });
  await writeProvenance(provenance, `submit-${basename(filePath)}`);

  return { ...submission, models, gen_params: genParams, provenance };
}

export async function getOutput(
  promptId: string,
  outputIndex: number = 0,
): Promise<Record<string, unknown>> {
  const client = await getMcpClient();
  const result = (await client.callTool("get_output", {
    prompt_id: promptId,
    output_index: outputIndex,
  })) as { content?: { text?: string }[] };

  if (result.content?.[0]?.text) {
    try {
      return JSON.parse(result.content[0].text);
    } catch {
      return { output: result.content[0].text };
    }
  }

  throw new Error("No output returned — upstream returned an empty payload");
}

/**
 * List saved workflows stored in the workspace.
 */
export async function listWorkflows(): Promise<Record<string, unknown>> {
  const client = await getMcpClient();
  const result = (await client.callTool("list_saved_workflows", {})) as {
    content?: { text?: string }[];
  };

  const data = parseJsonFromContent(result.content) as Record<
    string,
    unknown
  > | null;
  if (!data) {
    throw new Error(
      "No workflows returned — upstream returned an empty payload",
    );
  }

  const workflows = Array.isArray(data.data)
    ? data.data
    : Array.isArray(data)
      ? data
      : [];
  return { count: workflows.length, workflows };
}

/**
 * Run a workflow already saved in the workspace by filename or workflow_id.
 * Optionally override inputs: `{ nodeId: { inputName: value } }`.
 */
export async function runSavedWorkflow(
  filenameOrId: string,
  options?: {
    inputOverrides?: Record<string, Record<string, unknown>>;
    confirm?: boolean;
    ackModel?: string;
  },
): Promise<Record<string, unknown>> {
  const client = await getMcpClient();

  // Saved workflows live server-side, so we cannot introspect their checkpoint.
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

  // Detect UUID format → use workflow_id; otherwise → filename
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      filenameOrId,
    );
  const args: Record<string, unknown> = isUuid
    ? { workflow_id: filenameOrId }
    : { filename: filenameOrId };

  if (options?.inputOverrides) args.input_overrides = options.inputOverrides;
  if (options?.confirm) args.confirm = true;

  const result = (await client.callTool("run_saved_workflow", args)) as {
    content?: { text?: string }[];
  };

  const data = parseJsonFromContent(result.content) as Record<
    string,
    unknown
  > | null;
  let response: Record<string, unknown>;
  if (data) {
    response = data;
  } else {
    const text = result.content?.[0]?.text;
    if (text) {
      try {
        response = JSON.parse(text);
      } catch {
        response = { result: text };
      }
    } else {
      throw new Error(
        "No run_saved_workflow response returned — upstream returned an empty payload",
      );
    }
  }

  if (options?.confirm) {
    const provenance = buildProvenance({
      command: "workflow run",
      target: filenameOrId,
      ackModel: options?.ackModel,
      models: [],
      genParams: {},
    });
    await writeProvenance(provenance, `run-${filenameOrId}`);
    return { ...response, provenance };
  }

  return response;
}

/**
 * Make a completed job's output available as input for a new workflow.
 * Returns a filename usable in LoadImage nodes.
 */
export async function usePreviousOutput(
  promptId: string,
  outputIndex = 0,
): Promise<Record<string, unknown>> {
  const client = await getMcpClient();
  const result = (await client.callTool("use_previous_output", {
    prompt_id: promptId,
    output_index: outputIndex,
  })) as { content?: { text?: string }[] };

  const data = parseJsonFromContent(result.content) as Record<
    string,
    unknown
  > | null;
  if (data) return data;

  const text = result.content?.[result.content.length - 1]?.text;
  if (text) return { filename: text };

  throw new Error(
    "No use_previous_output response returned — upstream returned an empty payload",
  );
}
