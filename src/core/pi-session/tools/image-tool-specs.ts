import type { ImageApi, ImageModel } from '@earendil-works/pi-ai';
import type { ToolCatalogEntry } from '@shared/types/tools';
import { TOOL_GENERATE_IMAGE } from '../../../shared/tool-names';

/**
 * The image tool's active-set name, Tools-panel row, settings and model rules. Only type imports and the
 * leaf `tool-names` module, so `tools/deferred-tools.ts` can compose the name without loading the tool
 * body (see the import-discipline guard in `tool-search.test.ts`).
 */

export const IMAGE_PI_TOOL_NAMES: readonly string[] = [TOOL_GENERATE_IMAGE];

/**
 * The pi providers whose image models Damocles offers, each on pi's own credential for it: OpenRouter's key or sign-in
 * (`damocles.explore.apiKey.openrouter` is its runtime key) and Radius's key or sign-in.
 */
export const IMAGE_PROVIDERS = ['openrouter', 'radius'] as const;
export type ImageProvider = (typeof IMAGE_PROVIDERS)[number];

// Proper nouns, never translated.
export const IMAGE_PROVIDER_NAMES: Readonly<Record<ImageProvider, string>> = { openrouter: 'OpenRouter', radius: 'Radius' };

/** A `damocles.imageGeneration.model` value read as the provider and the provider's own model id. */
export interface ImageModelRef {
  readonly provider: ImageProvider;
  readonly id: string;
}

/**
 * `damocles.imageGeneration.model` is `<provider>/<id>`, split at the first `/` because OpenRouter's ids hold one too. A
 * value that names no image provider is a bare OpenRouter id an older version stored (`migrateImageModelSetting`).
 * A bare id that itself starts with `openrouter/` (`openrouter/auto`) reads as id `auto`: the migration runs before pi's catalog loads.
 */
export function imageModelRef(value: string): ImageModelRef {
  const slash = value.indexOf('/');
  const provider = IMAGE_PROVIDERS.find((known) => known === value.slice(0, slash));
  return slash > 0 && provider !== undefined ? { provider, id: value.slice(slash + 1) } : { provider: 'openrouter', id: value };
}

/** The setting's value for a provider's model. */
export function imageModelValue(provider: ImageProvider, id: string): string {
  return `${provider}/${id}`;
}

/** A stored value with its provider named: a bare OpenRouter id gains `openrouter/`; "" (no model) stays. */
export function qualifiedImageModel(value: string): string {
  if (value === '') return value;
  const ref = imageModelRef(value);
  return imageModelValue(ref.provider, ref.id);
}

/**
 * Whether Damocles offers this catalog model: every price in every tier, `imageOutput` included, finite and non-negative,
 * and a positive output or image token price, because pi's token-priced `usage` is the recorded spend whenever the
 * response carries no billed cost, and a model priced at zero for both would record $0.
 * A negative price (a models.json entry, or OpenRouter's -1 router price before pi maps it to 0 in `openrouter-api.js`
 * `perMillion`) would make pi record a negative cost that disables the budget limit.
 */
export function isOfferedImageModel(model: ImageModel<ImageApi>): boolean {
  const imageOutput = model.cost.imageOutput ?? 0;
  const prices = [model.cost, ...(model.cost.tiers ?? [])].flatMap((rates) => [rates.input, rates.output, rates.cacheRead, rates.cacheWrite]);
  return [...prices, imageOutput].every((price) => Number.isFinite(price) && price >= 0) && (model.cost.output > 0 || imageOutput > 0);
}

/** pi's documented `ImagesOptions.aspectRatio` values and every ThemeSet `generate.aspect` (`THEME_IMAGE_ASPECTS`), which a theme image is asked with. */
export const IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '16:10', '21:9', '3:2', '4:3', '9:16'] as const;
/** pi's documented `ImagesOptions.size` values. */
export const IMAGE_SIZES = ['1K', '2K', '4K'] as const;

export const IMAGE_SETTINGS_SECTION = 'damocles.imageGeneration';
/** User scope only: package.json lists it in `restrictedConfigurations` with `scope: application`. */
export const IMAGE_ENABLED_SETTING = 'damocles.imageGeneration.enabled';
export const IMAGE_MODEL_SETTING = 'damocles.imageGeneration.model';

export const IMAGE_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  {
    name: TOOL_GENERATE_IMAGE,
    label: 'Generate image',
    description: 'Generate an image with an OpenRouter or Radius model and save it as a new file.',
    group: 'image',
    toggleable: true,
  },
];
