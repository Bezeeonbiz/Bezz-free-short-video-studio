import {
  parseProductionScriptJson,
  validateProductionScript,
  type CharacterProfile,
  type ProductionAspectRatio,
  type ProductionScript,
} from '../types/productionScript';
import { PipelineError } from './errors';

export interface DeepSeekPlanRequest {
  concept: string;
  sceneCount: number;
  visualStyle: string;
  aspectRatio: ProductionAspectRatio;
  characters: CharacterProfile[];
}

export interface DeepSeekPlanResult {
  script: ProductionScript;
  warnings: string[];
}

export const DEEPSEEK_CHAT_MODEL = 'deepseek-chat';

/**
 * The prompt deliberately describes the complete schema rather than asking for
 * a loose outline. Reference images stay in the browser and are never sent to
 * the planning model; only the textual character bank is included.
 */
export function buildDeepSeekSystemPrompt(): string {
  return `You are a professional short-film director and prompt engineer. Return ONLY one valid JSON object, with no Markdown fences and no explanatory text. The JSON must conform to this ProductionScript shape: {
  "title": "string",
  "aspect_ratio": "16:9" | "3:4" | "1:1",
  "characters": [{"id":"string","name":"string","visualDescription":"string"}],
  "scenes": [{
    "scene_number": 1,
    "duration": 5,
    "camera_angle": "string",
    "pacing": "string",
    "visual_prompt": "string",
    "ambient_sound": "string",
    "dialogue": "string",
    "character_names": ["exact character name"]
  }]
}
Use exactly the requested number of scenes, numbered sequentially from 1. Every scene must have a specific camera_angle and pacing, a detailed visual_prompt, an ambient_sound cue, and dialogue (use an empty string only when there is genuinely no dialogue). Durations must be numbers from 4 to 12 seconds. aspect_ratio must be one of the three safe values; never use 9:16 because Agnes Flash can rotate it incorrectly. character_names must exactly match names in characters. Keep character descriptions consistent across scenes and make the story cohesive.`;
}

export function buildDeepSeekUserPrompt(request: DeepSeekPlanRequest): string {
  const bank = request.characters.map((character) => ({
    id: character.id,
    name: character.name,
    visualDescription: character.visualDescription,
  }));
  return JSON.stringify({
    story_concept: request.concept.trim(),
    target_scene_count: request.sceneCount,
    visual_style: request.visualStyle.trim(),
    aspect_ratio: request.aspectRatio,
    character_bank: bank,
    instructions: 'Create the complete ProductionScript JSON now. Use the supplied character names exactly and do not include reference images.',
  }, null, 2);
}

/** Merge planner output with the authoritative local bank, retaining image data URLs. */
export function attachCharacterBank(
  script: ProductionScript,
  bank: readonly CharacterProfile[],
): ProductionScript {
  if (bank.length === 0) return script;
  const characters = [...script.characters];
  const aliases = new Map<string, string>();

  for (const profile of bank) {
    const index = characters.findIndex((character) =>
      character.id === profile.id || character.name === profile.name);
    if (index >= 0) {
      const previous = characters[index];
      if (previous.name !== profile.name) aliases.set(previous.name, profile.name);
      if (previous.id !== profile.id) aliases.set(previous.id, profile.name);
      characters[index] = { ...profile };
    } else {
      // Avoid duplicate IDs if the planner invented a character with the same id.
      const id = characters.some((character) => character.id === profile.id)
        ? `bank-${profile.id}`
        : profile.id;
      characters.push({ ...profile, id });
    }
  }

  const scenes = script.scenes.map((scene) => ({
    ...scene,
    character_names: scene.character_names.map((name) => aliases.get(name) || name),
  }));
  return { ...script, characters, scenes };
}

function responseError(status: number, body: unknown): PipelineError {
  const detail = typeof body === 'object' && body !== null
    ? JSON.stringify(body) || String(body)
    : String(body || `HTTP ${status}`);
  if (status === 401 || status === 403) {
    return new PipelineError(
      'AUTH_ERROR',
      'DeepSeek rejected the API key. Check the DeepSeek key in Studio settings and try again.',
      detail,
      { retryable: false },
    );
  }
  if (status === 429) {
    return new PipelineError(
      'RATE_LIMIT',
      'DeepSeek is rate limited. Wait briefly and try planning again.',
      detail,
      { retryable: true },
    );
  }
  if ([408, 425, 502, 503, 504].includes(status)) {
    return new PipelineError(
      'NETWORK_ERROR',
      'DeepSeek is temporarily unavailable. Check the connection and try planning again.',
      detail,
      { retryable: true },
    );
  }
  return new PipelineError(
    'SCHEMA_PARSE_ERROR',
    'DeepSeek could not complete the planning request. Review the request and try again.',
    detail,
    { retryable: false },
  );
}

function plannerNetworkError(error: unknown): PipelineError {
  if (error instanceof PipelineError) return error;
  return new PipelineError(
    'NETWORK_ERROR',
    'Could not reach DeepSeek. Check the connection and try planning again.',
    error instanceof Error ? error.stack || error.message : String(error),
    { retryable: true, cause: error },
  );
}

/** Call the same-origin Pages Function and validate the returned ProductionScript. */
export async function planProductionScript(
  request: DeepSeekPlanRequest,
  apiKey: string,
  signal?: AbortSignal,
): Promise<DeepSeekPlanResult> {
  if (!apiKey.trim()) {
    throw new PipelineError('AUTH_ERROR', 'Add a DeepSeek API key in Studio settings before planning.');
  }
  if (!request.concept.trim()) {
    throw new PipelineError('SCHEMA_PARSE_ERROR', 'Describe the story concept before planning.');
  }
  if (!Number.isInteger(request.sceneCount) || request.sceneCount < 1 || request.sceneCount > 20) {
    throw new PipelineError('SCHEMA_PARSE_ERROR', 'Target scene count must be between 1 and 20.');
  }

  let response: Response;
  try {
    response = await fetch('/api/deepseek', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeepSeek-API-Key': apiKey.trim(),
      },
      body: JSON.stringify({
        model: DEEPSEEK_CHAT_MODEL,
        messages: [
          { role: 'system', content: buildDeepSeekSystemPrompt() },
          { role: 'user', content: buildDeepSeekUserPrompt(request) },
        ],
        response_format: { type: 'json_object' },
      }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw plannerNetworkError(error);
  }

  let responseText = '';
  try {
    responseText = await response.text();
  } catch (error) {
    throw plannerNetworkError(error);
  }
  let data: unknown;
  try {
    data = JSON.parse(responseText) as unknown;
  } catch (error) {
    if (!response.ok) throw responseError(response.status, responseText);
    throw new PipelineError(
      'SCHEMA_PARSE_ERROR',
      'DeepSeek returned a response that could not be read.',
      error instanceof Error ? error.stack || error.message : responseText || String(error),
      { retryable: false },
    );
  }
  if (!response.ok) throw responseError(response.status, data);

  const choice = (data as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0];
  const rawContent = choice?.message?.content;
  const content = typeof rawContent === 'string'
    ? rawContent
    : rawContent && typeof rawContent === 'object'
      ? JSON.stringify(rawContent)
      : '';
  if (!content.trim()) {
    throw new PipelineError(
      'SCHEMA_PARSE_ERROR',
      'DeepSeek returned no script content. Try planning again.',
      JSON.stringify(data),
      { retryable: true },
    );
  }

  const parsed = parseProductionScriptJson(content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, ''));
  if (!parsed.script) {
    throw new PipelineError(
      'SCHEMA_PARSE_ERROR',
      'DeepSeek did not return a valid ProductionScript. Inspect the debug detail and try again.',
      parsed.errors.join('\n') || content,
      { retryable: false },
    );
  }

  const merged = attachCharacterBank(parsed.script, request.characters);
  const validation = validateProductionScript(merged);
  if (!validation.valid) {
    // Keep the parser's useful normalization warnings in the technical detail.
    throw new PipelineError(
      'SCHEMA_PARSE_ERROR',
      'DeepSeek returned a script with schema errors. Review the character names and required scene fields.',
      [...parsed.errors, ...validation.errors].join('\n') || content,
      { retryable: false },
    );
  }

  const warnings = [...parsed.warnings];
  if (merged.scenes.length !== request.sceneCount) {
    warnings.push(`Planner returned ${merged.scenes.length} scenes instead of the requested ${request.sceneCount}; review the preview before generating.`);
  }
  return { script: validation.script || merged, warnings };
}
