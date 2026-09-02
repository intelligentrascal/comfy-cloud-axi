import { describe, it, expect } from "vitest";
import {
  applyCheckpointOverride,
  buildProvenance,
  extractGenParams,
  extractModelsFromWorkflow,
  gateDecision,
  isStockDefault,
  primaryModel,
} from "../src/model-gate.js";

// The exact workflow shape that slipped through to SD 1.5 (reproduced from the
// PNG chunk metadata of the shipped curriculum assets).
const SD15_WORKFLOW: Record<string, unknown> = {
  "3": {
    class_type: "KSampler",
    inputs: {
      cfg: 8.0,
      latent_image: ["5", 0],
      model: ["4", 0],
      negative: ["7", 0],
      positive: ["6", 0],
      sampler_name: "euler",
      scheduler: "normal",
      seed: 0,
      steps: 20,
    },
  },
  "4": {
    class_type: "CheckpointLoaderSimple",
    inputs: { ckpt_name: "v1-5-pruned-emaonly-fp16.safetensors" },
  },
  "5": {
    class_type: "EmptyLatentImage",
    inputs: { batch_size: 1, height: 1024, width: 1536 },
  },
  "6": {
    class_type: "CLIPTextEncode",
    _meta: { title: "CLIP Text Encode (Positive)" },
    inputs: { clip: ["4", 1], text: "a colorful illustration" },
  },
  "7": {
    class_type: "CLIPTextEncode",
    _meta: { title: "CLIP Text Encode (Negative)" },
    inputs: { clip: ["4", 1], text: "" },
  },
  "8": {
    class_type: "VAEDecode",
    inputs: { samples: ["3", 0], vae: ["4", 2] },
  },
  "9": {
    class_type: "SaveImage",
    inputs: { filename_prefix: "ComfyUI", images: ["8", 0] },
  },
};

const FLUX_WORKFLOW: Record<string, unknown> = {
  "1": {
    class_type: "UNETLoader",
    inputs: { unet_name: "flux1-dev.safetensors", weight_dtype: "default" },
  },
  "2": {
    class_type: "CheckpointLoaderSimple",
    inputs: { ckpt_name: "sdxl-base-1.0.safetensors" },
  },
};

describe("extractModelsFromWorkflow", () => {
  it("extracts the checkpoint from the API/prompt node-map format", () => {
    const models = extractModelsFromWorkflow(SD15_WORKFLOW);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      node_id: "4",
      class_type: "CheckpointLoaderSimple",
      kind: "checkpoint",
      model_name: "v1-5-pruned-emaonly-fp16.safetensors",
    });
  });

  it("extracts multiple model loaders and orders checkpoint/diffusion first", () => {
    const models = extractModelsFromWorkflow(FLUX_WORKFLOW);
    const names = models.map((m) => m.model_name);
    expect(names).toContain("flux1-dev.safetensors");
    expect(names).toContain("sdxl-base-1.0.safetensors");
    expect(primaryModel(models)?.model_name).toBe("flux1-dev.safetensors");
  });

  it("extracts the first widget value from UI-format nodes", () => {
    const uiWorkflow = {
      nodes: [
        {
          id: 7,
          type: "CheckpointLoaderSimple",
          widgets_values: ["v1-5-pruned-emaonly-fp16.safetensors"],
        },
        { id: 8, type: "KSampler", widgets_values: [123, 20, 8] },
      ],
      links: [],
    };
    const models = extractModelsFromWorkflow(uiWorkflow);
    expect(models).toHaveLength(1);
    expect(models[0].model_name).toBe("v1-5-pruned-emaonly-fp16.safetensors");
  });

  it("returns an empty list for a workflow with no model loaders", () => {
    const models = extractModelsFromWorkflow({
      "1": { class_type: "SaveImage", inputs: {} },
    });
    expect(models).toHaveLength(0);
  });
});

describe("extractGenParams", () => {
  it("reads resolution, sampler, steps, seed, and the positive prompt", () => {
    const params = extractGenParams(SD15_WORKFLOW);
    expect(params.width).toBe(1536);
    expect(params.height).toBe(1024);
    expect(params.steps).toBe(20);
    expect(params.sampler).toBe("euler");
    expect(params.seed).toBe(0);
    expect(params.positive_prompt).toBe("a colorful illustration");
    expect(params.negative_prompt).toBe("");
  });
});

describe("isStockDefault", () => {
  it("flags the SD 1.x stock default family", () => {
    expect(isStockDefault("v1-5-pruned-emaonly-fp16.safetensors")).toBe(true);
    expect(isStockDefault("sd-v1-5-fp16.safetensors")).toBe(true);
    expect(isStockDefault("v1-4-pruned.safetensors")).toBe(true);
    expect(isStockDefault("runwayml/stable-diffusion-v1-5")).toBe(true);
  });

  it("does not flag modern checkpoints", () => {
    expect(isStockDefault("flux1-dev.safetensors")).toBe(false);
    expect(isStockDefault("sdxl-base-1.0.safetensors")).toBe(false);
    expect(isStockDefault("sd3.5-large.safetensors")).toBe(false);
  });
});

describe("gateDecision", () => {
  it("proceeds when nothing is being spent", () => {
    expect(
      gateDecision({ spend: false, modelsKnown: true, models: [] }).action,
    ).toBe("proceed");
  });

  it("requires a model name on server-saved workflows when spending", () => {
    const d = gateDecision({ spend: true, modelsKnown: false, models: [] });
    expect(d.action).toBe("require-model-name");
  });

  it("proceeds on server-saved workflows when the model is named", () => {
    const d = gateDecision({
      spend: true,
      modelsKnown: false,
      models: [],
      ackModel: "flux1-dev.safetensors",
    });
    expect(d.action).toBe("proceed");
  });

  it("requires a model name when a checkpoint is present but unnamed", () => {
    const models = extractModelsFromWorkflow(SD15_WORKFLOW);
    const d = gateDecision({ spend: true, modelsKnown: true, models });
    expect(d.action).toBe("require-model-name");
  });

  it("rejects an ack that does not match the checkpoint", () => {
    const models = extractModelsFromWorkflow(SD15_WORKFLOW);
    const d = gateDecision({
      spend: true,
      modelsKnown: true,
      models,
      ackModel: "flux1-dev.safetensors",
    });
    expect(d.action).toBe("require-model-name");
  });

  it("rejects acknowledging the stock SD 1.x default (must override)", () => {
    const models = extractModelsFromWorkflow(SD15_WORKFLOW);
    const d = gateDecision({
      spend: true,
      modelsKnown: true,
      models,
      ackModel: "v1-5-pruned-emaonly-fp16.safetensors",
    });
    expect(d.action).toBe("require-checkpoint-override");
  });

  it("allows overriding the stock SD 1.x default with --checkpoint", () => {
    const models = extractModelsFromWorkflow(SD15_WORKFLOW);
    const d = gateDecision({
      spend: true,
      modelsKnown: true,
      models,
      checkpoint: "flux1-dev.safetensors",
    });
    expect(d.action).toBe("proceed");
  });

  it("proceeds on a modern checkpoint when ack matches", () => {
    const models = extractModelsFromWorkflow(FLUX_WORKFLOW);
    const d = gateDecision({
      spend: true,
      modelsKnown: true,
      models,
      ackModel: "flux1-dev.safetensors",
    });
    expect(d.action).toBe("proceed");
  });
});

describe("applyCheckpointOverride", () => {
  it("rewrites the checkpoint and diffusion loaders in place", () => {
    const workflow = JSON.parse(JSON.stringify(SD15_WORKFLOW)) as Record<
      string,
      unknown
    >;
    applyCheckpointOverride(workflow, "flux1-dev.safetensors");
    const models = extractModelsFromWorkflow(workflow);
    expect(models).toHaveLength(1);
    expect(models[0].model_name).toBe("flux1-dev.safetensors");
  });
});

describe("buildProvenance", () => {
  it("records the model, command, and target", () => {
    const p = buildProvenance({
      command: "workflow submit",
      target: "curriculum.json",
      ackModel: "flux1-dev.safetensors",
      models: [],
      genParams: {},
    });
    expect(p.tool).toBe("comfy-cloud-axi");
    expect(p.command).toBe("workflow submit");
    expect(p.target).toBe("curriculum.json");
    expect(p.ack_model).toBe("flux1-dev.safetensors");
    expect(p.generated_at).toBeTruthy();
  });
});
