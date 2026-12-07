import { randomBytes } from 'crypto';
import { link, lstat, mkdir, open, rename, rm } from 'fs/promises';
import { basename, dirname, extname, join } from 'path';
import { Type } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantImages, ImageApi, ImageContent, ImageModel, ImagesContext, Usage } from '@earendil-works/pi-ai';
import type { ToolGroupUnavailableReason } from '@shared/types/tools';
import type { PiCodingAgentModule } from '../pi-loader';
import type { FetchWrapper, RoutedImagesOptions } from '../user-models';
import { TOOL_GENERATE_IMAGE } from '../../../shared/tool-names';
import { log } from '../../logger';
import { resolveToCwd } from './search-tools';
import { IMAGE_ASPECT_RATIOS, IMAGE_SIZES, imageModelRef, isOfferedImageModel } from './image-tool-specs';

/** The slice of pi's `ModelRuntime` the image tool and its eligibility read; `wrapFetch` needs the runtime `routeRequests` wrapped. */
export interface ImageRuntime {
  getModelOfType(type: 'image', provider: string, id: string): ImageModel<ImageApi> | undefined;
  getModelsOfType(type: 'image', provider?: string): readonly ImageModel<ImageApi>[];
  hasConfiguredAuth(provider: string): boolean;
  generateImages(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: { signal?: AbortSignal; timeoutMs?: number; maxRetries?: number; aspectRatio?: string; size?: string; sessionId?: string } & RoutedImagesOptions,
  ): Promise<AssistantImages>;
}

/** Bounds each attempt; pi's image requests (`postJsonRequest`) have no timeout of their own. */
export const IMAGE_TIMEOUT_MS: number = 3 * 60 * 1000;

/** The configured model (a `damocles.imageGeneration.model` value), when pi's catalog has it and offers it (see `isOfferedImageModel`). */
function offeredImageModel(runtime: ImageRuntime | null, modelValue: string): ImageModel<ImageApi> | undefined {
  const ref = imageModelRef(modelValue);
  const model = runtime?.getModelOfType('image', ref.provider, ref.id);
  return model && isOfferedImageModel(model) ? model : undefined;
}

export type ImageAvailability = { available: true } | { available: false; reason: Extract<ToolGroupUnavailableReason, 'noModel' | 'unknownModel' | 'noOpenRouterKey' | 'noRadiusCredential'> };

/**
 * Whether GenerateImage can run with this model value: it resolves in pi's image catalog, Damocles offers it
 * (`isOfferedImageModel`), and pi holds a credential for its provider. `hasConfiguredAuth` reads the same credential
 * `generateImages` authenticates with, so the ToolSearch menu lists the tool exactly when a call can authenticate.
 */
export function imageAvailability(modelValue: string, runtime: ImageRuntime | null): ImageAvailability {
  if (!modelValue) return { available: false, reason: 'noModel' };
  const model = offeredImageModel(runtime, modelValue);
  if (!runtime || !model) return { available: false, reason: 'unknownModel' };
  if (!runtime.hasConfiguredAuth(model.provider)) return { available: false, reason: model.provider === 'radius' ? 'noRadiusCredential' : 'noOpenRouterKey' };
  return { available: true };
}

/** `provider` and `model` are on every outcome, so `/stats` attributes the spend to the image model. */
export interface ImageToolDetails {
  provider: string;
  model: string;
  /** The absolute path written; this and the rest only when a file was written. */
  filePath?: string;
  mimeType?: string;
  bytes?: number;
}

export interface ImageToolDeps {
  pi: PiCodingAgentModule;
  cwd: string;
  /** pi's model runtime, or null before it initializes. */
  getRuntime: () => ImageRuntime | null;
  /** The model to bill this call to, a `damocles.imageGeneration.model` value: the one its approval prompt showed, else the setting's. */
  getModelId: (toolCallId: string) => string;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

/** The file signature each allowed type starts with; the data URL's declared type is not proof of the bytes. */
function hasSignature(mimeType: string, bytes: Buffer): boolean {
  switch (mimeType) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg': return bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    case 'image/webp': return bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
    default: return false;
  }
}

const imageSchema = Type.Object(
  {
    prompt: Type.String({ description: 'What the image should show.' }),
    file_path: Type.String({ description: 'Where to save the image: a new file ending in .png, .jpg, .jpeg or .webp. Must not exist.' }),
    aspect_ratio: Type.Optional(Type.Union(IMAGE_ASPECT_RATIOS.map((ratio) => Type.Literal(ratio)), { description: "Width to height; default the model's own. A model may refuse a ratio it does not support." })),
    size: Type.Optional(Type.Union(IMAGE_SIZES.map((size) => Type.Literal(size)), { description: "The resolution; default the model's own. A larger size costs more, and a model may refuse one it does not support." })),
  },
  { additionalProperties: false },
);

type ImageToolResult = AgentToolResult<ImageToolDetails>;

/** A failed call. Returned, never thrown, so pi keeps `usage` on the toolResult and the spend is counted. */
function failure(text: string, details: ImageToolDetails, usage?: Usage): ImageToolResult {
  return { content: [{ type: 'text', text }], details, isError: true, ...(usage ? { usage } : {}) };
}

/**
 * Wraps the fetch pi's OpenRouter request goes through (a gateway route's transport or the global one) to also read the
 * `usage.cost` (USD) OpenRouter billed from the same response. For `openrouter-chat-images` (`/chat/completions`) pi's
 * catalog-priced `usage` drops it unless the body says `is_byok`; `openrouter-images` (`/images`) takes it directly, so
 * `billedUsage` keeps pi's total there. One per call, so parallel calls never mix costs.
 */
function billedCostFetch(): { wrap: FetchWrapper; billed: () => Promise<number | undefined> } {
  let billed: Promise<number | undefined> = Promise.resolve(undefined);
  return {
    wrap: (send) => async (input, init) => {
      const response = await send(input, init);
      // A body that fails to read or parse fails pi's own read too; the caller logs the missing cost.
      billed = response.clone().json().then(
        (body: unknown) => {
          const usage = (body as { usage?: { cost?: unknown; is_byok?: unknown } } | null)?.usage;
          // A BYOK `usage.cost` is only OpenRouter's fee; pi adds the upstream cost when `cost_details` has it.
          if (usage?.is_byok === true) return undefined;
          const cost = usage?.cost;
          return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
        },
        () => undefined,
      );
      return response;
    },
    billed: () => billed,
  };
}

/**
 * pi's usage with the billed cost as its total; the output cost takes what pi's prompt-side estimate leaves. A total pi
 * already took from the provider stays: for a BYOK call it adds the upstream cost that `usage.cost` leaves out.
 */
function billedUsage(usage: Usage, billed: number | undefined, model: ImageModel<ImageApi>): Usage {
  if (usage.cost.totalFromProvider === true) return usage;
  if (billed === undefined) {
    // pi's `parsePiUsage` flags only its own estimate `false`; a backend's reported total may carry no flag.
    if (model.provider === 'openrouter' || usage.cost.totalFromProvider === false) {
      log('[GenerateImage] the %s/%s response carried no billed cost; recording pi\'s catalog estimate', model.provider, model.id);
    }
    return usage;
  }
  const { input, cacheRead, cacheWrite } = usage.cost;
  return { ...usage, cost: { ...usage.cost, output: Math.max(0, billed - input - cacheRead - cacheWrite), total: billed } };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** link() errors of a file system without hard links (FAT, exFAT, some network shares); Windows reports FAT's as EISDIR. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EISDIR']);

/**
 * Creates `filePath` holding `bytes`, never replacing a file, so a reader sees no file or the whole image: a synced hidden
 * temp file in the same folder is hard-linked into place, which fails with EEXIST if the name was taken meanwhile.
 * The temp file is always removed.
 */
async function createFileAtomically(filePath: string, bytes: Buffer, signal: AbortSignal | undefined): Promise<void> {
  const temp = join(dirname(filePath), `.${basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const handle = await open(temp, 'wx');
    try {
      await handle.writeFile(bytes, signal ? { signal } : {});
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    try {
      await link(temp, filePath);
    } catch (err) {
      if (!LINK_UNSUPPORTED.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      // rename replaces an existing file, so one created between this check and the rename is lost.
      if (await pathExists(filePath)) throw Object.assign(new Error(`EEXIST: file already exists, ${filePath}`), { code: 'EEXIST' });
      await rename(temp, filePath);
    }
  } finally {
    await rm(temp, { force: true }).catch((err: unknown) => log('[GenerateImage] could not remove the temp file %s: %s', temp, err));
  }
}

/** One generated image as the model declared it (`image/jpg` read as `image/jpeg`), or why there is none; `usage` is billed either way. */
export type ImageGeneration =
  | { readonly ok: true; readonly model: string; readonly mimeType: string; readonly data: string; readonly usage?: Usage }
  | { readonly ok: false; readonly configured: boolean; readonly error: string; readonly usage?: Usage };

/** One image to generate. `sessionId` is the requesting session's id, which a provider that takes it (Radius) uses to attribute the request. */
export interface ImageRequest {
  readonly prompt: string;
  readonly aspectRatio?: string;
  readonly size?: string;
  readonly sessionId?: string;
}

/**
 * Generates one image with the offered model `modelValue` (a `damocles.imageGeneration.model` value) and nothing else: no
 * file is written. `signal` reaches the HTTP request. Never log the prompt or the provider's response.
 */
export async function generateImage(runtime: ImageRuntime | null, modelValue: string, request: ImageRequest, signal: AbortSignal | undefined): Promise<ImageGeneration> {
  const model = modelValue ? offeredImageModel(runtime, modelValue) : undefined;
  if (!runtime || !model) return { ok: false, configured: false, error: 'Image generation is not configured: choose an image model in Settings.' };
  // An abortableTool wrapper would answer first and drop the usage of a response that landed as the turn was aborted.
  const context: ImagesContext = { input: [{ type: 'text', text: request.prompt }] };
  const cost = model.provider === 'openrouter' ? billedCostFetch() : undefined;
  const result = await runtime.generateImages(model, context, {
    ...(signal ? { signal } : {}),
    ...(cost ? { wrapFetch: cost.wrap } : {}),
    timeoutMs: IMAGE_TIMEOUT_MS,
    // Each attempt can bill an image while only the last response's usage is recorded; pi-image retries twice by default.
    maxRetries: 0,
    ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
    ...(request.size !== undefined ? { size: request.size } : {}),
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
  });
  const usage = result.usage ? billedUsage(result.usage, await cost?.billed(), model) : undefined;
  const billed = usage ? { usage } : {};
  if (result.stopReason !== 'stop') {
    return { ok: false, configured: true, error: `Image generation ${result.stopReason === 'aborted' ? 'was aborted' : 'failed'}${result.errorMessage ? `: ${result.errorMessage}` : ''}.`, ...billed };
  }
  const image = result.output.find((block): block is ImageContent => block.type === 'image');
  if (!image) return { ok: false, configured: true, error: 'The image model returned no image.', ...billed };
  const declared = image.mimeType.toLowerCase();
  return { ok: true, model: model.id, mimeType: declared === 'image/jpg' ? 'image/jpeg' : declared, data: image.data, ...billed };
}

/** The bytes of generated `data` when it is exact base64 of a PNG, JPEG or WebP image of `mimeType`, else undefined. */
export function generatedImageBytes(mimeType: string, data: string): Buffer | undefined {
  // A round trip, not a regex: a regex over a multi-megabyte payload overflows V8's stack and loses `usage`.
  const bytes = Buffer.from(data, 'base64');
  return bytes.length === 0 || bytes.toString('base64') !== data || !hasSignature(mimeType, bytes) ? undefined : bytes;
}

/**
 * The deferred `GenerateImage` tool. It runs after the write gate approved `file_path` and the prompt,
 * so it never changes the path: a format the extension does not match fails, writes nothing, and names
 * the returned type. Never log the prompt or the provider's response.
 */
export function createGenerateImageTool(deps: ImageToolDeps): ToolDefinition {
  const { pi, cwd, getRuntime, getModelId } = deps;
  return pi.defineTool<typeof imageSchema, ImageToolDetails>({
    name: TOOL_GENERATE_IMAGE,
    label: 'Generate image',
    description:
      'Generate an image from a text prompt with the configured image model and save it as a NEW file. ' +
      'file_path must end in .png, .jpg, .jpeg or .webp and must not exist; existing files are never overwritten. ' +
      'The model chooses the image format and most image models return PNG, so use .png unless an earlier call in this session returned another type. ' +
      'When the format does not match the extension, nothing is written and the error names the returned type, so call again with that extension. ' +
      'Each call is billed to the user\'s account with the model\'s provider (OpenRouter or Radius).',
    parameters: imageSchema,
    execute: async (toolCallId, params, signal, _onUpdate, ctx): Promise<ImageToolResult> => {
      const modelValue = getModelId(toolCallId);
      const ref = imageModelRef(modelValue);
      const details: ImageToolDetails = { provider: ref.provider, model: ref.id };
      const filePath = resolveToCwd(params.file_path, ctx?.cwd || cwd);
      const expectedMime = MIME_BY_EXTENSION[extname(filePath).toLowerCase()];
      if (!expectedMime) return failure(`file_path must end in .png, .jpg, .jpeg or .webp: ${params.file_path}`, details);
      if (await pathExists(filePath)) {
        return failure(`${params.file_path} already exists. GenerateImage only creates new files; choose a path that does not exist.`, details);
      }

      const sessionId = ctx?.sessionManager.getSessionId();
      const generated = await generateImage(getRuntime(), modelValue, {
        prompt: params.prompt,
        ...(params.aspect_ratio !== undefined ? { aspectRatio: params.aspect_ratio } : {}),
        ...(params.size !== undefined ? { size: params.size } : {}),
        ...(sessionId ? { sessionId } : {}),
      }, signal);
      const usage = generated.usage;
      if (!generated.ok) return failure(generated.configured ? `${generated.error} Nothing was written.` : generated.error, details, usage);
      const { mimeType } = generated;
      if (mimeType !== expectedMime) {
        const suggested = EXTENSION_BY_MIME[mimeType];
        return failure(
          `The model returned ${mimeType}, which does not match ${params.file_path}. Nothing was written.` +
            (suggested ? ` Call GenerateImage again with a file_path ending in ${suggested}.` : ' That type cannot be saved; try another prompt or model.'),
          details,
          usage,
        );
      }
      const bytes = generatedImageBytes(mimeType, generated.data);
      if (!bytes) return failure(`The image model returned data that is not a valid ${mimeType} image. Nothing was written.`, details, usage);

      // A response that landed as the turn was aborted is still billed: keep its usage and write nothing.
      if (signal?.aborted) return failure('Image generation was aborted. Nothing was written.', details, usage);
      try {
        await mkdir(dirname(filePath), { recursive: true });
        if (signal?.aborted) return failure('Image generation was aborted. Nothing was written.', details, usage);
        await createFileAtomically(filePath, bytes, signal);
      } catch (err) {
        if (signal?.aborted) return failure('Image generation was aborted. Nothing was written.', details, usage);
        const code = (err as NodeJS.ErrnoException).code;
        return failure(
          code === 'EEXIST'
            ? `${params.file_path} was created while the image was generating. Nothing was written; choose a path that does not exist.`
            : `Could not write ${params.file_path}: ${err instanceof Error ? err.message : String(err)}`,
          details,
          usage,
        );
      }

      return {
        content: [
          { type: 'text', text: `Saved a ${mimeType} image (${bytes.length} bytes) generated by ${generated.model} to ${params.file_path}.` },
          { type: 'image', mimeType, data: generated.data },
        ],
        details: { ...details, filePath, mimeType, bytes: bytes.length },
        ...(usage ? { usage } : {}),
      };
    },
  });
}
