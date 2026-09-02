/**
 * Model-selection gate for Comfy Cloud generation.
 *
 * The workflow/template paths historically ran whatever checkpoint was baked
 * into the workflow JSON — the ComfyUI stock template defaults to SD 1.5
 * (`v1-5-pruned-emaonly-fp16.safetensors`) — with no step that surfaced or
 * approved the model. This module is the enforcement layer: it extracts the
 * model(s) a workflow will actually run, detects stock/legacy defaults, and
 * returns a decision that the command functions act on before any credit is
 * spent. Nothing here talks to MCP. `writeProvenance` is the single
 * best-effort I/O helper; the decision/extraction logic is pure and unit-tested.
 */

export interface ExtractedModel {
  node_id: string;
  class_type: string;
  kind: string;
  model_name: string;
}

export interface GenParams {
  width?: number;
  height?: number;
  batch_size?: number;
  steps?: number;
  sampler?: string;
  scheduler?: string;
  cfg?: number;
  seed?: number;
  positive_prompt?: string;
  negative_prompt?: string;
}

export interface Provenance {
  generated_at: string;
  tool: "comfy-cloud-axi";
  command: string;
  target: string;
  ack_model?: string;
  checkpoint?: string;
  models: ExtractedModel[];
  gen_params: GenParams;
}

export type GateDecision =
  | { action: "proceed" }
  | { action: "require-model-name"; reason: string }
  | {
      action: "require-checkpoint-override";
      reason: string;
      model_name: string;
    };

export interface GateInput {
  /** Will this invocation spend credits (confirm flag, or a direct-submit path)? */
  spend: boolean;
  /** Did we introspect the workflow? false for server-saved run/templates. */
  modelsKnown: boolean;
  models: ExtractedModel[];
  ackModel?: string;
  checkpoint?: string;
}

interface WorkflowNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
  _meta?: { title?: string };
  type?: string;
  id?: string | number;
  widgets_values?: unknown[];
}

// Model-loading node types and the input fields that carry the model name.
const MODEL_LOADERS: Record<string, { kind: string; fields: string[] }> = {
  CheckpointLoaderSimple: { kind: "checkpoint", fields: ["ckpt_name"] },
  CheckpointLoader: { kind: "checkpoint", fields: ["ckpt_name"] },
  UNETLoader: { kind: "diffusion", fields: ["unet_name"] },
  DiffusersLoader: { kind: "diffusion", fields: ["model_name", "unet_name"] },
  CLIPLoader: { kind: "clip", fields: ["clip_name"] },
  DualCLIPLoader: { kind: "clip", fields: ["clip_name1", "clip_name2"] },
  VAELoader: { kind: "vae", fields: ["vae_name"] },
  LoraLoader: { kind: "lora", fields: ["lora_name"] },
  LoraLoaderModelOnly: { kind: "lora", fields: ["lora_name"] },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** API/prompt format: { "1": { class_type, inputs }, "2": {...} }. */
function isApiFormat(
  workflow: unknown,
): workflow is Record<string, WorkflowNode> {
  if (!isRecord(workflow)) return false;
  const entries = Object.entries(workflow);
  if (entries.length === 0) return false;
  return entries.every(
    ([, v]) => isRecord(v) && ("class_type" in v || "inputs" in v),
  );
}

/** UI format: { nodes: [...], links: [...] }. */
function isUiFormat(workflow: unknown): workflow is { nodes: unknown[] } {
  return isRecord(workflow) && Array.isArray(workflow.nodes);
}

/**
 * Extract every model a workflow references (checkpoint, diffusion, clip, vae,
 * lora). Handles both the API/prompt node map and the UI `nodes` array format.
 */
export function extractModelsFromWorkflow(workflow: unknown): ExtractedModel[] {
  const models: ExtractedModel[] = [];

  if (isApiFormat(workflow)) {
    for (const [nodeId, node] of Object.entries(workflow)) {
      const classType = node.class_type;
      if (!classType || !isRecord(node.inputs)) continue;
      const loader = MODEL_LOADERS[classType];
      if (!loader) continue;
      for (const field of loader.fields) {
        const value = node.inputs[field];
        if (typeof value === "string" && value.trim() !== "") {
          models.push({
            node_id: nodeId,
            class_type: classType,
            kind: loader.kind,
            model_name: value.trim(),
          });
        }
      }
    }
    return models;
  }

  if (isUiFormat(workflow)) {
    workflow.nodes.forEach((raw, index) => {
      if (!isRecord(raw)) return;
      const node = raw as WorkflowNode;
      const classType = node.type;
      if (typeof classType !== "string" || !MODEL_LOADERS[classType]) return;
      const nodeId =
        typeof node.id === "string"
          ? node.id
          : node.id !== undefined
            ? String(node.id)
            : String(index);
      const widgets = Array.isArray(node.widgets_values)
        ? node.widgets_values
        : [];
      const first = widgets[0];
      if (typeof first === "string" && first.trim() !== "") {
        models.push({
          node_id: nodeId,
          class_type: classType,
          kind: MODEL_LOADERS[classType].kind,
          model_name: first.trim(),
        });
      }
    });
  }

  return models;
}

/** Extract generation parameters (resolution, sampler, prompt) for provenance. */
export function extractGenParams(workflow: unknown): GenParams {
  const params: GenParams = {};
  if (!isApiFormat(workflow)) return params;

  for (const node of Object.values(workflow)) {
    const classType = node.class_type;
    const inputs = node.inputs;
    if (!classType || !isRecord(inputs)) continue;

    if (
      classType === "EmptyLatentImage" ||
      classType === "EmptySD3LatentImage"
    ) {
      if (typeof inputs.width === "number") params.width = inputs.width;
      if (typeof inputs.height === "number") params.height = inputs.height;
      if (typeof inputs.batch_size === "number")
        params.batch_size = inputs.batch_size;
    } else if (classType === "KSampler" || classType === "KSamplerAdvanced") {
      if (typeof inputs.steps === "number") params.steps = inputs.steps;
      if (typeof inputs.sampler_name === "string")
        params.sampler = inputs.sampler_name;
      if (typeof inputs.scheduler === "string")
        params.scheduler = inputs.scheduler;
      if (typeof inputs.cfg === "number") params.cfg = inputs.cfg;
      if (typeof inputs.seed === "number") params.seed = inputs.seed;
    } else if (
      classType === "CLIPTextEncode" &&
      typeof inputs.text === "string"
    ) {
      const title = node._meta?.title?.toLowerCase() ?? "";
      if (title.includes("negative")) params.negative_prompt = inputs.text;
      else if (!params.positive_prompt) params.positive_prompt = inputs.text;
    }
  }

  return params;
}

const STOCK_DEFAULT_RE =
  /(^|[^a-z0-9])(v1[-_.\s]?[45]|sd[-_.\s]?1[-_.\s]?[45]|runwayml)([^a-z0-9]|$)/i;

/**
 * True when a model name is the legacy SD 1.x family that ships as ComfyUI's
 * stock default — the model that must never be silently acknowledged.
 */
export function isStockDefault(modelName: string): boolean {
  return STOCK_DEFAULT_RE.test(modelName);
}

/** The model that actually generates the image (checkpoint/diffusion first). */
export function primaryModel(
  models: ExtractedModel[],
): ExtractedModel | undefined {
  return (
    models.find((m) => m.kind === "checkpoint" || m.kind === "diffusion") ??
    models[0]
  );
}

/**
 * Decide whether a generation may proceed given what the agent has named.
 * Pure: the command functions throw when this returns a non-proceed action.
 */
export function gateDecision(input: GateInput): GateDecision {
  if (!input.spend) return { action: "proceed" };

  // Server-saved workflow/template: the checkpoint is not introspectable, so
  // require the agent to name the model it intends to run.
  if (!input.modelsKnown) {
    if (!input.ackModel && !input.checkpoint) {
      return {
        action: "require-model-name",
        reason:
          "this workflow/template is saved server-side so its model cannot be introspected — name the model with --ack-model <name> before confirming",
      };
    }
    return { action: "proceed" };
  }

  const primary = primaryModel(input.models);
  if (!primary) return { action: "proceed" }; // nothing to gate (e.g. partner API nodes only)

  if (!input.ackModel && !input.checkpoint) {
    return {
      action: "require-model-name",
      reason: `this workflow runs checkpoint "${primary.model_name}" — name it with --ack-model or override it with --checkpoint before spending`,
    };
  }

  if (
    input.ackModel &&
    !input.checkpoint &&
    input.ackModel !== primary.model_name
  ) {
    return {
      action: "require-model-name",
      reason: `--ack-model "${input.ackModel}" does not match the workflow's checkpoint "${primary.model_name}"`,
    };
  }

  if (!input.checkpoint && isStockDefault(primary.model_name)) {
    return {
      action: "require-checkpoint-override",
      reason: `"${primary.model_name}" is the stock SD 1.x default — override it with --checkpoint <name> instead of acknowledging it`,
      model_name: primary.model_name,
    };
  }

  return { action: "proceed" };
}

export function buildProvenance(args: {
  command: string;
  target: string;
  ackModel?: string;
  checkpoint?: string;
  models: ExtractedModel[];
  genParams: GenParams;
}): Provenance {
  const provenance: Provenance = {
    generated_at: new Date().toISOString(),
    tool: "comfy-cloud-axi",
    command: args.command,
    target: args.target,
    models: args.models,
    gen_params: args.genParams,
  };
  if (args.ackModel) provenance.ack_model = args.ackModel;
  if (args.checkpoint) provenance.checkpoint = args.checkpoint;
  return provenance;
}

/**
 * Override every checkpoint/diffusion loader in the workflow with `checkpoint`.
 * Returns the mutated object (same reference). Supports API and UI formats.
 */
export function applyCheckpointOverride(
  workflow: Record<string, unknown>,
  checkpoint: string,
): Record<string, unknown> {
  const setField = (node: WorkflowNode) => {
    const loader = MODEL_LOADERS[node.class_type ?? node.type ?? ""];
    if (!loader) return;
    if (loader.kind !== "checkpoint" && loader.kind !== "diffusion") return;
    if (isRecord(node.inputs)) {
      node.inputs[loader.fields[0]] = checkpoint;
    }
    if (Array.isArray(node.widgets_values)) {
      node.widgets_values[0] = checkpoint;
    }
  };

  if (isApiFormat(workflow)) {
    for (const node of Object.values(workflow)) setField(node);
  } else if (isUiFormat(workflow)) {
    workflow.nodes.forEach((raw) => {
      if (isRecord(raw)) setField(raw as WorkflowNode);
    });
  }

  return workflow;
}

/** Throw a plain Error when a gate decision blocks generation. */
export function assertGatePassed(decision: GateDecision): void {
  if (decision.action === "proceed") return;
  throw new Error(
    `model gate: ${decision.reason}` +
      (decision.action === "require-checkpoint-override"
        ? `\nRun: comfy-cloud-axi search-models "<your model>" to pick, then pass --checkpoint <name>`
        : `\nRun: comfy-cloud-axi search-models "<query>" to pick the model, then re-run with --ack-model <name>`),
  );
}

/**
 * Write a provenance sidecar next to the CWD so the model that produced an
 * asset is always recoverable. Best-effort: never throws — the provenance is
 * also returned in the command result, so a write failure must not fail the
 * generation.
 */
export async function writeProvenance(
  provenance: Provenance,
  baseName: string,
): Promise<string | null> {
  const safe =
    baseName.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") ||
    "generation";
  const { writeFile } = await import("node:fs/promises");
  const path = `${process.cwd()}/${safe}.provenance.json`;
  try {
    await writeFile(path, JSON.stringify(provenance, null, 2), "utf-8");
    return path;
  } catch {
    return null;
  }
}
