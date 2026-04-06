#!/usr/bin/env node

/**
 * WorldLabs Marble MCP Server
 * 
 * Provides MCP tools for interacting with the WorldLabs Marble API
 * to generate, manage, and retrieve 3D worlds.
 * 
 * API Reference: https://docs.worldlabs.ai/api
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import dotenv from "dotenv";
import { readFileSync } from "fs";
import path from "path";

// Load .env from the project directory
dotenv.config();

const API_BASE = "https://api.worldlabs.ai";
const API_KEY = process.env.WLT_API_KEY || process.env.WORLDLABS_API_KEY || "";

if (!API_KEY) {
  console.error("WARNING: No API key found. Set WLT_API_KEY or WORLDLABS_API_KEY in your .env file.");
}

// ─── API Helper ───────────────────────────────────────────────────────────────

async function apiRequest(
  method: "GET" | "POST" | "PUT",
  endpoint: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<unknown> {
  const url = `${API_BASE}${endpoint}`;
  const headers: Record<string, string> = {
    "WLT-Api-Key": API_KEY,
    ...extraHeaders,
  };

  if (body && method !== "GET") {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`API error ${response.status}: ${errorText}`);
  }

  return response.json();
}

// ─── Response Formatting Helpers ──────────────────────────────────────────────

function formatWorldResponse(world: any): string {
  const lines: string[] = [];
  lines.push(`🌍 World: ${world.display_name || "(unnamed)"}`);
  lines.push(`   ID: ${world.world_id || world.id}`);
  lines.push(`   Marble URL: ${world.world_marble_url}`);

  if (world.model) lines.push(`   Model: ${world.model}`);
  if (world.created_at) lines.push(`   Created: ${world.created_at}`);
  if (world.tags?.length) lines.push(`   Tags: ${world.tags.join(", ")}`);

  if (world.assets) {
    lines.push(`   Assets:`);
    if (world.assets.caption) lines.push(`     Caption: ${world.assets.caption}`);
    if (world.assets.thumbnail_url) lines.push(`     Thumbnail: ${world.assets.thumbnail_url}`);
    if (world.assets.imagery?.pano_url) lines.push(`     Panorama: ${world.assets.imagery.pano_url}`);
    if (world.assets.mesh?.collider_mesh_url) lines.push(`     Collider mesh: ${world.assets.mesh.collider_mesh_url}`);
    if (world.assets.splats?.spz_urls) {
      const spz = world.assets.splats.spz_urls;
      lines.push(`     Splats (SPZ):`);
      if (spz["100k"]) lines.push(`       100k: ${spz["100k"]}`);
      if (spz["500k"]) lines.push(`       500k: ${spz["500k"]}`);
      if (spz["full_res"]) lines.push(`       Full res: ${spz["full_res"]}`);
    }
  }

  if (world.world_prompt) {
    lines.push(`   Prompt type: ${world.world_prompt.type}`);
    if (world.world_prompt.text_prompt) {
      lines.push(`   Text prompt: ${world.world_prompt.text_prompt}`);
    }
  }

  return lines.join("\n");
}

function formatOperationResponse(op: any): string {
  const lines: string[] = [];
  lines.push(`⚙️ Operation: ${op.operation_id}`);
  lines.push(`   Done: ${op.done}`);
  if (op.created_at) lines.push(`   Created: ${op.created_at}`);
  if (op.updated_at) lines.push(`   Updated: ${op.updated_at}`);
  if (op.expires_at) lines.push(`   Expires: ${op.expires_at}`);

  if (op.error) {
    lines.push(`   ❌ Error: ${op.error.message || JSON.stringify(op.error)}`);
  }

  if (op.metadata) {
    if (op.metadata.progress) {
      lines.push(`   Status: ${op.metadata.progress.status}`);
      if (op.metadata.progress.description) {
        lines.push(`   Progress: ${op.metadata.progress.description}`);
      }
    }
    if (op.metadata.world_id) {
      lines.push(`   World ID: ${op.metadata.world_id}`);
    }
  }

  if (op.done && op.response) {
    lines.push(`\n${formatWorldResponse(op.response)}`);
  }

  return lines.join("\n");
}

// ─── Server Setup ─────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "marble-worldlabs",
  version: "1.0.0",
});

// ─── Tool: Health Check ───────────────────────────────────────────────────────

server.tool(
  "health_check",
  "Check if the WorldLabs Marble API is reachable and responding.",
  {},
  async () => {
    try {
      const result = await apiRequest("GET", "/marble/v1/");
      return {
        content: [{ type: "text", text: `✅ API is healthy.\n${JSON.stringify(result, null, 2)}` }],
      };
    } catch (err: any) {
      return {
        content: [{ type: "text", text: `❌ API health check failed: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// ─── Tool: Generate World from Text ───────────────────────────────────────────

server.tool(
  "generate_world_from_text",
  "Generate a 3D world from a text description. Returns an operation ID to poll for completion. World generation takes ~5 minutes.",
  {
    text_prompt: z.string().describe("Text description of the world to generate (e.g. 'A mystical forest with glowing mushrooms')"),
    display_name: z.string().optional().describe("Display name for the world"),
    model: z.enum(["marble-1.1-plus", "marble-1.1", "marble-1.0", "marble-1.0-draft"]).default("marble-1.1").describe("Model to use. marble-1.1-plus creates bigger worlds for outdoor/large spaces."),
    tags: z.array(z.string()).optional().describe("Tags to associate with the world"),
    seed: z.number().int().min(0).optional().describe("Random seed for reproducible generation"),
    is_public: z.boolean().default(false).describe("Whether the world should be publicly visible"),
    disable_recaption: z.boolean().optional().describe("If true, use text_prompt as-is without AI recaptioning"),
  },
  async (args) => {
    try {
      const body: any = {
        world_prompt: {
          type: "text",
          text_prompt: args.text_prompt,
        },
        model: args.model,
        permission: { public: args.is_public },
      };
      if (args.display_name) body.display_name = args.display_name;
      if (args.tags) body.tags = args.tags;
      if (args.seed !== undefined) body.seed = args.seed;
      if (args.disable_recaption !== undefined) body.world_prompt.disable_recaption = args.disable_recaption;

      const result = await apiRequest("POST", "/marble/v1/worlds:generate", body);
      return {
        content: [{ type: "text", text: `🚀 World generation started!\n\n${formatOperationResponse(result)}\n\nUse get_operation_status with the operation_id to check progress. Generation typically takes ~5 minutes.` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to start generation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Generate World from Image URL ──────────────────────────────────────

server.tool(
  "generate_world_from_image_url",
  "Generate a 3D world from an image at a public URL. Optionally include a text prompt for guidance. Returns an operation ID to poll.",
  {
    image_url: z.string().url().describe("Public URL of the image (jpg, jpeg, png, webp)"),
    text_prompt: z.string().optional().describe("Optional text guidance for the generation"),
    display_name: z.string().optional().describe("Display name for the world"),
    model: z.enum(["marble-1.1-plus", "marble-1.1", "marble-1.0", "marble-1.0-draft"]).default("marble-1.1").describe("Model to use"),
    is_pano: z.boolean().default(false).describe("Set true if the input image is a panorama"),
    tags: z.array(z.string()).optional().describe("Tags to associate with the world"),
    seed: z.number().int().min(0).optional().describe("Random seed for reproducible generation"),
    is_public: z.boolean().default(false).describe("Whether the world should be publicly visible"),
    disable_recaption: z.boolean().optional().describe("If true, use text_prompt as-is without AI recaptioning"),
  },
  async (args) => {
    try {
      const body: any = {
        world_prompt: {
          type: "image",
          image_prompt: {
            source: "uri",
            uri: args.image_url,
          },
        },
        model: args.model,
        permission: { public: args.is_public },
      };
      if (args.text_prompt) body.world_prompt.text_prompt = args.text_prompt;
      if (args.is_pano) body.world_prompt.is_pano = args.is_pano;
      if (args.display_name) body.display_name = args.display_name;
      if (args.tags) body.tags = args.tags;
      if (args.seed !== undefined) body.seed = args.seed;
      if (args.disable_recaption !== undefined) body.world_prompt.disable_recaption = args.disable_recaption;

      const result = await apiRequest("POST", "/marble/v1/worlds:generate", body);
      return {
        content: [{ type: "text", text: `🚀 World generation from image started!\n\n${formatOperationResponse(result)}\n\nUse get_operation_status to check progress (~5 minutes).` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to start generation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Generate World from Image Base64 ───────────────────────────────────

server.tool(
  "generate_world_from_image_base64",
  "Generate a 3D world from a base64-encoded image. Useful for local files or programmatically generated images.",
  {
    image_base64: z.string().describe("Base64-encoded image data"),
    extension: z.enum(["jpg", "jpeg", "png", "webp"]).default("png").describe("Image file extension"),
    text_prompt: z.string().optional().describe("Optional text guidance for the generation"),
    display_name: z.string().optional().describe("Display name for the world"),
    model: z.enum(["marble-1.1-plus", "marble-1.1", "marble-1.0", "marble-1.0-draft"]).default("marble-1.1").describe("Model to use"),
    is_pano: z.boolean().default(false).describe("Set true if the input image is a panorama"),
    tags: z.array(z.string()).optional().describe("Tags"),
    seed: z.number().int().min(0).optional().describe("Random seed"),
    is_public: z.boolean().default(false).describe("Whether the world should be publicly visible"),
  },
  async (args) => {
    try {
      const body: any = {
        world_prompt: {
          type: "image",
          image_prompt: {
            source: "data_base64",
            data_base64: args.image_base64,
            extension: args.extension,
          },
        },
        model: args.model,
        permission: { public: args.is_public },
      };
      if (args.text_prompt) body.world_prompt.text_prompt = args.text_prompt;
      if (args.is_pano) body.world_prompt.is_pano = args.is_pano;
      if (args.display_name) body.display_name = args.display_name;
      if (args.tags) body.tags = args.tags;
      if (args.seed !== undefined) body.seed = args.seed;

      const result = await apiRequest("POST", "/marble/v1/worlds:generate", body);
      return {
        content: [{ type: "text", text: `🚀 World generation from image started!\n\n${formatOperationResponse(result)}\n\nUse get_operation_status to check progress (~5 minutes).` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to start generation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Generate World from Video URL ──────────────────────────────────────

server.tool(
  "generate_world_from_video_url",
  "Generate a 3D world from a video at a public URL. Returns an operation ID to poll.",
  {
    video_url: z.string().url().describe("Public URL of the video (mp4, mov, mkv)"),
    text_prompt: z.string().optional().describe("Optional text guidance"),
    display_name: z.string().optional().describe("Display name for the world"),
    model: z.enum(["marble-1.1-plus", "marble-1.1", "marble-1.0", "marble-1.0-draft"]).default("marble-1.1").describe("Model to use"),
    tags: z.array(z.string()).optional().describe("Tags"),
    seed: z.number().int().min(0).optional().describe("Random seed"),
    is_public: z.boolean().default(false).describe("Whether the world should be publicly visible"),
    disable_recaption: z.boolean().optional().describe("If true, use text_prompt as-is without AI recaptioning"),
  },
  async (args) => {
    try {
      const body: any = {
        world_prompt: {
          type: "video",
          video_prompt: {
            source: "uri",
            uri: args.video_url,
          },
        },
        model: args.model,
        permission: { public: args.is_public },
      };
      if (args.text_prompt) body.world_prompt.text_prompt = args.text_prompt;
      if (args.display_name) body.display_name = args.display_name;
      if (args.tags) body.tags = args.tags;
      if (args.seed !== undefined) body.seed = args.seed;
      if (args.disable_recaption !== undefined) body.world_prompt.disable_recaption = args.disable_recaption;

      const result = await apiRequest("POST", "/marble/v1/worlds:generate", body);
      return {
        content: [{ type: "text", text: `🚀 World generation from video started!\n\n${formatOperationResponse(result)}\n\nUse get_operation_status to check progress (~5 minutes).` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to start generation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Generate World from Multiple Images ───────────────────────────────

server.tool(
  "generate_world_from_multi_image",
  "Generate a 3D world from multiple images of the same scene, each with an optional azimuth angle. Up to 4 images (or 8 in reconstruction mode).",
  {
    images: z.array(z.object({
      url: z.string().url().describe("Public URL of the image"),
      azimuth: z.number().optional().describe("Horizontal angle in degrees: 0=front, 90=right, 180=back, 270=left"),
    })).min(2).max(8).describe("Array of images with optional azimuth angles"),
    text_prompt: z.string().optional().describe("Optional text guidance"),
    display_name: z.string().optional().describe("Display name for the world"),
    model: z.enum(["marble-1.1-plus", "marble-1.1", "marble-1.0", "marble-1.0-draft"]).default("marble-1.1").describe("Model to use"),
    reconstruct_images: z.boolean().default(false).describe("Enable reconstruction mode (allows up to 8 images instead of 4)"),
    tags: z.array(z.string()).optional().describe("Tags"),
    seed: z.number().int().min(0).optional().describe("Random seed"),
    is_public: z.boolean().default(false).describe("Whether the world should be publicly visible"),
    disable_recaption: z.boolean().optional().describe("If true, use text_prompt as-is without AI recaptioning"),
  },
  async (args) => {
    try {
      const multiImagePrompt = args.images.map((img) => ({
        azimuth: img.azimuth ?? null,
        content: {
          source: "uri" as const,
          uri: img.url,
        },
      }));

      const body: any = {
        world_prompt: {
          type: "multi-image",
          multi_image_prompt: multiImagePrompt,
          reconstruct_images: args.reconstruct_images,
        },
        model: args.model,
        permission: { public: args.is_public },
      };
      if (args.text_prompt) body.world_prompt.text_prompt = args.text_prompt;
      if (args.display_name) body.display_name = args.display_name;
      if (args.tags) body.tags = args.tags;
      if (args.seed !== undefined) body.seed = args.seed;
      if (args.disable_recaption !== undefined) body.world_prompt.disable_recaption = args.disable_recaption;

      const result = await apiRequest("POST", "/marble/v1/worlds:generate", body);
      return {
        content: [{ type: "text", text: `🚀 World generation from ${args.images.length} images started!\n\n${formatOperationResponse(result)}\n\nUse get_operation_status to check progress (~5 minutes).` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to start generation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Generate World from Media Asset ────────────────────────────────────

server.tool(
  "generate_world_from_media_asset",
  "Generate a 3D world using a previously uploaded media asset (image or video). Use prepare_media_upload first to get a media_asset_id.",
  {
    media_asset_id: z.string().describe("ID of the previously uploaded media asset"),
    media_type: z.enum(["image", "video"]).describe("Whether the media asset is an image or video"),
    text_prompt: z.string().optional().describe("Optional text guidance"),
    display_name: z.string().optional().describe("Display name for the world"),
    model: z.enum(["marble-1.1-plus", "marble-1.1", "marble-1.0", "marble-1.0-draft"]).default("marble-1.1").describe("Model to use"),
    is_pano: z.boolean().default(false).describe("(Image only) Set true if the image is a panorama"),
    tags: z.array(z.string()).optional().describe("Tags"),
    seed: z.number().int().min(0).optional().describe("Random seed"),
    is_public: z.boolean().default(false).describe("Whether the world should be publicly visible"),
  },
  async (args) => {
    try {
      const promptKey = args.media_type === "image" ? "image_prompt" : "video_prompt";
      const body: any = {
        world_prompt: {
          type: args.media_type,
          [promptKey]: {
            source: "media_asset",
            media_asset_id: args.media_asset_id,
          },
        },
        model: args.model,
        permission: { public: args.is_public },
      };
      if (args.text_prompt) body.world_prompt.text_prompt = args.text_prompt;
      if (args.media_type === "image" && args.is_pano) body.world_prompt.is_pano = args.is_pano;
      if (args.display_name) body.display_name = args.display_name;
      if (args.tags) body.tags = args.tags;
      if (args.seed !== undefined) body.seed = args.seed;

      const result = await apiRequest("POST", "/marble/v1/worlds:generate", body);
      return {
        content: [{ type: "text", text: `🚀 World generation from media asset started!\n\n${formatOperationResponse(result)}\n\nUse get_operation_status to check progress (~5 minutes).` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to start generation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Get Operation Status ───────────────────────────────────────────────

server.tool(
  "get_operation_status",
  "Check the status of a world generation operation. Poll this after starting generation to see when it completes (~5 minutes). When done=true, includes the generated world details and asset URLs.",
  {
    operation_id: z.string().describe("The operation ID returned from a generate_world call"),
  },
  async (args) => {
    try {
      const result = await apiRequest("GET", `/marble/v1/operations/${args.operation_id}`);
      return {
        content: [{ type: "text", text: formatOperationResponse(result) }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to get operation: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Wait for Operation ─────────────────────────────────────────────────

server.tool(
  "wait_for_operation",
  "Poll an operation until it completes or times out. Automatically checks every 15 seconds for up to 10 minutes. Returns the final operation status with world details when done.",
  {
    operation_id: z.string().describe("The operation ID to wait for"),
    poll_interval_seconds: z.number().int().min(5).max(60).default(15).describe("Seconds between polls (default 15)"),
    timeout_seconds: z.number().int().min(30).max(900).default(600).describe("Maximum wait time in seconds (default 600 = 10 min)"),
  },
  async (args) => {
    const startTime = Date.now();
    const timeoutMs = args.timeout_seconds * 1000;
    const intervalMs = args.poll_interval_seconds * 1000;
    let lastResult: any = null;

    try {
      while (Date.now() - startTime < timeoutMs) {
        lastResult = await apiRequest("GET", `/marble/v1/operations/${args.operation_id}`);

        if (lastResult.done) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          return {
            content: [{ type: "text", text: `✅ Operation completed in ${elapsed}s!\n\n${formatOperationResponse(lastResult)}` }],
          };
        }

        if (lastResult.error) {
          return {
            content: [{ type: "text", text: `❌ Operation failed:\n\n${formatOperationResponse(lastResult)}` }],
            isError: true,
          };
        }

        // Wait before next poll
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }

      // Timed out
      const elapsed = Math.round((Date.now() - startTime) / 1000);
      return {
        content: [{ type: "text", text: `⏱️ Timed out after ${elapsed}s. Last status:\n\n${formatOperationResponse(lastResult)}\n\nYou can continue polling with get_operation_status.` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Error during polling: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Get World ──────────────────────────────────────────────────────────

server.tool(
  "get_world",
  "Get full details of a generated world by its ID, including asset URLs (splats, mesh, panorama, thumbnail).",
  {
    world_id: z.string().describe("The world ID to retrieve"),
  },
  async (args) => {
    try {
      const result: any = await apiRequest("GET", `/marble/v1/worlds/${args.world_id}`);
      // The response may wrap the world in a "world" key
      const world = result.world || result;
      return {
        content: [{ type: "text", text: formatWorldResponse(world) }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to get world: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: List Worlds ────────────────────────────────────────────────────────

server.tool(
  "list_worlds",
  "List your generated worlds with optional filters for status, model, tags, date range, and visibility.",
  {
    page_size: z.number().int().min(1).max(100).default(20).describe("Number of results per page"),
    page_token: z.string().optional().describe("Pagination token from a previous response"),
    status: z.enum(["SUCCEEDED", "PENDING", "FAILED", "RUNNING"]).optional().describe("Filter by generation status"),
    model: z.string().optional().describe("Filter by model (e.g. 'marble-1.1')"),
    tags: z.array(z.string()).optional().describe("Filter by tags (matches worlds with ANY of these tags)"),
    is_public: z.boolean().optional().describe("Filter by visibility (true=public, false=private)"),
    created_after: z.string().optional().describe("Filter by creation time (ISO 8601 timestamp)"),
    created_before: z.string().optional().describe("Filter by creation time (ISO 8601 timestamp)"),
    sort_by: z.enum(["created_at", "updated_at"]).default("created_at").describe("Sort field"),
  },
  async (args) => {
    try {
      const body: any = {
        page_size: args.page_size,
        sort_by: args.sort_by,
      };
      if (args.page_token) body.page_token = args.page_token;
      if (args.status) body.status = args.status;
      if (args.model) body.model = args.model;
      if (args.tags) body.tags = args.tags;
      if (args.is_public !== undefined) body.is_public = args.is_public;
      if (args.created_after) body.created_after = args.created_after;
      if (args.created_before) body.created_before = args.created_before;

      const result: any = await apiRequest("POST", "/marble/v1/worlds:list", body);

      const lines: string[] = [];
      lines.push(`📋 Worlds (${result.worlds?.length || 0} results):`);

      if (result.worlds?.length) {
        for (const world of result.worlds) {
          lines.push("");
          lines.push(formatWorldResponse(world));
        }
      } else {
        lines.push("   No worlds found matching the given filters.");
      }

      if (result.next_page_token) {
        lines.push(`\n📄 More results available. Use page_token: "${result.next_page_token}" to fetch next page.`);
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to list worlds: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Prepare Media Upload ───────────────────────────────────────────────

server.tool(
  "prepare_media_upload",
  "Prepare a media asset upload. Returns a signed URL for uploading an image or video file, plus a media_asset_id to use in world generation. After calling this, upload the file to the signed URL, then use generate_world_from_media_asset.",
  {
    file_name: z.string().describe("File name (e.g. 'landscape.jpg')"),
    kind: z.enum(["image", "video"]).describe("Media type"),
    extension: z.string().optional().describe("File extension without dot (e.g. 'jpg', 'mp4'). Auto-detected from file_name if omitted."),
  },
  async (args) => {
    try {
      const ext = args.extension || args.file_name.split(".").pop() || "";
      const body = {
        file_name: args.file_name,
        kind: args.kind,
        extension: ext,
      };

      const result: any = await apiRequest("POST", "/marble/v1/media-assets:prepare_upload", body);

      const lines: string[] = [];
      lines.push(`📤 Media upload prepared!`);
      lines.push(`   Media Asset ID: ${result.media_asset.media_asset_id || result.media_asset.id}`);
      lines.push(`   File: ${result.media_asset.file_name}`);
      lines.push(`   Kind: ${result.media_asset.kind}`);
      lines.push(`\n   Upload Info:`);
      lines.push(`   Method: ${result.upload_info.upload_method}`);
      lines.push(`   URL: ${result.upload_info.upload_url}`);
      if (result.upload_info.required_headers) {
        lines.push(`   Required Headers:`);
        for (const [k, v] of Object.entries(result.upload_info.required_headers)) {
          lines.push(`     ${k}: ${v}`);
        }
      }
      if (result.upload_info.curl_example) {
        lines.push(`\n   Curl Example:\n   ${result.upload_info.curl_example}`);
      }

      lines.push(`\nAfter uploading, use generate_world_from_media_asset with media_asset_id: "${result.media_asset.media_asset_id || result.media_asset.id}"`);

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to prepare upload: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Get Media Asset ────────────────────────────────────────────────────

server.tool(
  "get_media_asset",
  "Get metadata for a previously uploaded media asset by its ID.",
  {
    media_asset_id: z.string().describe("The media asset ID"),
  },
  async (args) => {
    try {
      const result: any = await apiRequest("GET", `/marble/v1/media-assets/${args.media_asset_id}`);

      const lines: string[] = [];
      lines.push(`📎 Media Asset: ${result.media_asset_id || result.id}`);
      lines.push(`   File: ${result.file_name}`);
      lines.push(`   Kind: ${result.kind}`);
      if (result.extension) lines.push(`   Extension: ${result.extension}`);
      if (result.created_at) lines.push(`   Created: ${result.created_at}`);
      if (result.updated_at) lines.push(`   Updated: ${result.updated_at}`);
      if (result.metadata) lines.push(`   Metadata: ${JSON.stringify(result.metadata)}`);

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to get media asset: ${err.message}` }], isError: true };
    }
  }
);

// ─── Tool: Upload Local File as Media Asset ───────────────────────────────────

server.tool(
  "upload_local_file",
  "Upload a local file (image or video) to WorldLabs as a media asset. Handles the full prepare → upload → return workflow. Returns a media_asset_id ready for world generation.",
  {
    file_path: z.string().describe("Absolute path to the local image or video file"),
    kind: z.enum(["image", "video"]).describe("Whether this is an image or video"),
  },
  async (args) => {
    try {
      const filePath = args.file_path;
      const fileName = path.basename(filePath);
      const ext = fileName.split(".").pop() || "";

      // Step 1: Prepare the upload
      const prepResult: any = await apiRequest("POST", "/marble/v1/media-assets:prepare_upload", {
        file_name: fileName,
        kind: args.kind,
        extension: ext,
      });

      const mediaAssetId = prepResult.media_asset.media_asset_id || prepResult.media_asset.id;
      const uploadUrl = prepResult.upload_info.upload_url;
      const requiredHeaders = prepResult.upload_info.required_headers || {};

      // Step 2: Read and upload the file
      const fileData = readFileSync(filePath);
      const uploadHeaders: Record<string, string> = { ...requiredHeaders };

      // Determine content type
      const mimeMap: Record<string, string> = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
        mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska",
      };
      if (mimeMap[ext.toLowerCase()]) {
        uploadHeaders["Content-Type"] = mimeMap[ext.toLowerCase()];
      }

      const uploadResponse = await fetch(uploadUrl, {
        method: prepResult.upload_info.upload_method || "PUT",
        headers: uploadHeaders,
        body: fileData,
      });

      if (!uploadResponse.ok) {
        const errText = await uploadResponse.text();
        throw new Error(`Upload failed (${uploadResponse.status}): ${errText}`);
      }

      return {
        content: [{
          type: "text",
          text: `✅ File uploaded successfully!\n\n   Media Asset ID: ${mediaAssetId}\n   File: ${fileName}\n   Kind: ${args.kind}\n\nUse generate_world_from_media_asset with this media_asset_id to create a world.`,
        }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `❌ Failed to upload file: ${err.message}` }], isError: true };
    }
  }
);

// ─── Start Server ─────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Marble WorldLabs MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
