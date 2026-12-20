export const PRODUCTION_ASPECT_RATIOS = ['16:9', '3:4', '1:1'] as const;

export type ProductionAspectRatio = (typeof PRODUCTION_ASPECT_RATIOS)[number];

export interface CharacterProfile {
  id: string;
  name: string;
  visualDescription: string;
  /** A data URL is preferred because it survives a checkpoint reload. */
  referenceImageDataUrl?: string;
}

export interface ProductionScene {
  scene_number: number;
  /** Agnes Flash accepts scene durations from 4 through 12 seconds. */
  duration: number;
  camera_angle: string;
  pacing: string;
  visual_prompt: string;
  ambient_sound: string;
  dialogue: string;
  character_names: string[];
}

export interface ProductionScript {
  title: string;
  aspect_ratio: ProductionAspectRatio;
  characters: CharacterProfile[];
  scenes: ProductionScene[];
}

export interface ProductionScriptValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  script?: ProductionScript;
}

export interface ProductionScriptParseResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  script: ProductionScript | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function isReferenceImage(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string' || !value.trim()) return false;
  if (value.startsWith('blob:')) return true;
  return /^data:image\/(png|jpe?g|webp);base64,/i.test(value);
}

export function clampSceneDuration(duration: number): number {
  if (!Number.isFinite(duration)) return 5;
  return Math.min(12, Math.max(4, duration));
}

/** Strict type guard for a character value. */
export function isCharacterProfile(value: unknown): value is CharacterProfile {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.id)
    && isNonEmptyString(value.name)
    && typeof value.visualDescription === 'string'
    && isReferenceImage(value.referenceImageDataUrl);
}

/** Strict type guard for a scene value. */
export function isProductionScene(value: unknown): value is ProductionScene {
  if (!isRecord(value)) return false;
  return Number.isInteger(value.scene_number)
    && typeof value.scene_number === 'number'
    && value.scene_number > 0
    && typeof value.duration === 'number'
    && Number.isFinite(value.duration)
    && value.duration >= 4
    && value.duration <= 12
    && typeof value.camera_angle === 'string'
    && value.camera_angle.trim().length > 0
    && typeof value.pacing === 'string'
    && value.pacing.trim().length > 0
    && typeof value.visual_prompt === 'string'
    && value.visual_prompt.trim().length > 0
    && typeof value.ambient_sound === 'string'
    && typeof value.dialogue === 'string'
    && isStringArray(value.character_names);
}

/** Strict type guard for the complete production script. */
export function isProductionScript(value: unknown): value is ProductionScript {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.title)
    || !PRODUCTION_ASPECT_RATIOS.includes(value.aspect_ratio as ProductionAspectRatio)
    || !Array.isArray(value.characters)
    || !value.characters.every(isCharacterProfile)
    || !Array.isArray(value.scenes)
    || value.scenes.length === 0
    || value.scenes.length > 20
    || !value.scenes.every(isProductionScene)) return false;
  const characterNames = new Set(value.characters.map((character) => character.name));
  const sceneNumbers = new Set<number>();
  return value.scenes.every((scene) => {
    if (sceneNumbers.has(scene.scene_number)
      || !scene.character_names.every((name) => characterNames.has(name))) return false;
    sceneNumbers.add(scene.scene_number);
    return true;
  });
}

/**
 * Validate without mutating the input. The returned script is the original value
 * when valid; callers that accept looser input should use parseProductionScriptInput.
 */
export function validateProductionScript(value: unknown): ProductionScriptValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isRecord(value)) {
    return { valid: false, errors: ['Expected a ProductionScript JSON object.'], warnings };
  }

  if (!isNonEmptyString(value.title)) errors.push('title must be a non-empty string.');

  const aspectRatio = value.aspect_ratio;
  if (aspectRatio === '9:16') {
    errors.push('aspect_ratio 9:16 is unsafe for Agnes Flash rotation; use 16:9, 3:4, or 1:1.');
  } else if (!PRODUCTION_ASPECT_RATIOS.includes(aspectRatio as ProductionAspectRatio)) {
    errors.push('aspect_ratio must be one of 16:9, 3:4, or 1:1.');
  }

  if (!Array.isArray(value.characters)) {
    errors.push('characters must be an array.');
  } else {
    const ids = new Set<string>();
    const names = new Set<string>();
    value.characters.forEach((character, index) => {
      const label = `characters[${index}]`;
      if (!isCharacterProfile(character)) {
        errors.push(`${label} must contain id, name, visualDescription, and a valid optional reference image.`);
        return;
      }
      if (ids.has(character.id)) errors.push(`${label}.id must be unique.`);
      if (names.has(character.name)) errors.push(`${label}.name must be unique.`);
      ids.add(character.id);
      names.add(character.name);
    });
  }

  if (!Array.isArray(value.scenes)) {
    errors.push('scenes must be an array.');
  } else {
    if (value.scenes.length === 0) errors.push('scenes must contain at least one scene.');
    if (value.scenes.length > 20) errors.push('scenes cannot contain more than 20 scenes.');
    const sceneNumbers = new Set<number>();
    const characterNames = new Set(
      Array.isArray(value.characters)
        ? value.characters.filter(isCharacterProfile).map((character) => character.name)
        : [],
    );

    value.scenes.forEach((scene, index) => {
      const label = `scenes[${index}]`;
      if (!isRecord(scene)) {
        errors.push(`${label} must be an object.`);
        return;
      }
      if (!Number.isInteger(scene.scene_number) || typeof scene.scene_number !== 'number' || scene.scene_number <= 0) {
        errors.push(`${label}.scene_number must be a positive integer.`);
      } else {
        if (sceneNumbers.has(scene.scene_number)) errors.push(`${label}.scene_number must be unique.`);
        sceneNumbers.add(scene.scene_number);
      }
      if (typeof scene.duration !== 'number' || !Number.isFinite(scene.duration)) {
        errors.push(`${label}.duration must be a finite number.`);
      } else if (scene.duration < 4 || scene.duration > 12) {
        errors.push(`${label}.duration must be between 4 and 12 seconds.`);
      }
      if (!isNonEmptyString(scene.camera_angle)) errors.push(`${label}.camera_angle is required.`);
      if (!isNonEmptyString(scene.pacing)) errors.push(`${label}.pacing is required.`);
      if (!isNonEmptyString(scene.visual_prompt)) errors.push(`${label}.visual_prompt is required.`);
      if (typeof scene.ambient_sound !== 'string') errors.push(`${label}.ambient_sound must be a string.`);
      if (typeof scene.dialogue !== 'string') errors.push(`${label}.dialogue must be a string.`);
      if (!isStringArray(scene.character_names)) {
        errors.push(`${label}.character_names must be an array of strings.`);
      } else {
        scene.character_names.forEach((name) => {
          if (!characterNames.has(name)) {
            errors.push(`${label}.character_names references unknown character “${name}”.`);
          }
        });
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    ...(errors.length === 0 ? { script: value as unknown as ProductionScript } : {}),
  };
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function asNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

function unwrapScriptValue(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if (value.script && typeof value.script === 'object') return value.script;
  if (value.production_script && typeof value.production_script === 'object') return value.production_script;
  if (value.data && typeof value.data === 'object' && !Array.isArray(value.data)) return value.data;
  return value;
}

function normalizeCharacter(value: unknown, index: number): CharacterProfile {
  if (typeof value === 'string') {
    return { id: `character-${index + 1}`, name: value.trim(), visualDescription: '' };
  }
  if (!isRecord(value)) return { id: `character-${index + 1}`, name: '', visualDescription: '' };
  const name = asString(value.name || value.character_name || value.characterName).trim();
  const reference = value.referenceImageDataUrl || value.reference_image_data_url || value.referenceImage;
  return {
    id: asString(value.id, `character-${index + 1}`).trim() || `character-${index + 1}`,
    name,
    visualDescription: asString(
      value.visualDescription || value.visual_description || value.description || value.visual,
    ),
    ...(typeof reference === 'string' && reference ? { referenceImageDataUrl: reference } : {}),
  };
}

function normalizeScene(
  value: unknown,
  index: number,
  warnings: string[],
  errors: string[],
): ProductionScene {
  if (!isRecord(value)) {
    errors.push(`scenes[${index}] must be an object.`);
    return {
      scene_number: index + 1,
      duration: 5,
      camera_angle: '',
      pacing: '',
      visual_prompt: '',
      ambient_sound: '',
      dialogue: '',
      character_names: [],
    };
  }

  const rawDuration = asNumber(value.duration ?? value.seconds ?? value.duration_seconds, 5);
  if (!Number.isFinite(rawDuration)) {
    errors.push(`scenes[${index}].duration must be a finite number.`);
  }
  const duration = Number.isFinite(rawDuration) ? clampSceneDuration(rawDuration) : Number.NaN;
  if (Number.isFinite(rawDuration) && rawDuration !== duration) {
    warnings.push(`Scene ${index + 1}: duration ${rawDuration} was clamped to ${duration} seconds.`);
  }
  const rawSceneNumber = asNumber(value.scene_number ?? value.sceneNumber ?? value.scene, index + 1);
  if (!Number.isInteger(rawSceneNumber) || rawSceneNumber <= 0) {
    errors.push(`scenes[${index}].scene_number must be a positive integer.`);
  }

  const rawNames = value.character_names ?? value.characterNames ?? value.characters
    ?? value.character_name ?? value.characterName;
  const characterNames = Array.isArray(rawNames)
    ? rawNames.map((name) => asString(name).trim()).filter(Boolean)
    : asString(rawNames).split(/\s*[,;&]\s*/).map((name) => name.trim()).filter(Boolean);

  return {
    scene_number: Number.isFinite(rawSceneNumber) ? rawSceneNumber : Number.NaN,
    duration,
    camera_angle: asString(value.camera_angle ?? value.cameraAngle ?? value.camera),
    pacing: asString(value.pacing ?? value.pacing_style ?? value.pacingStyle),
    visual_prompt: asString(value.visual_prompt ?? value.visualPrompt ?? value.prompt ?? value.visual),
    ambient_sound: asString(value.ambient_sound ?? value.ambientSound ?? value.sound),
    dialogue: asString(value.dialogue ?? value.narration ?? value.line),
    character_names: characterNames,
  };
}

function normalizeJsonScript(value: unknown, warnings: string[]): ProductionScriptParseResult {
  const unwrapped = unwrapScriptValue(value);
  const rawScenes = Array.isArray(unwrapped) ? unwrapped : isRecord(unwrapped) ? unwrapped.scenes : undefined;
  if (!Array.isArray(rawScenes)) {
    return { valid: false, errors: ['JSON must contain a scenes array.'], warnings, script: null };
  }

  const raw = isRecord(unwrapped) ? unwrapped : {};
  const errors: string[] = [];
  if (raw.characters !== undefined && !Array.isArray(raw.characters)) {
    errors.push('characters must be an array.');
  }
  const characters = Array.isArray(raw.characters)
    ? raw.characters.map(normalizeCharacter)
    : [];
  const knownNames = new Set(characters.map((character) => character.name).filter(Boolean));
  const scenes = rawScenes.map((scene, index) => normalizeScene(scene, index, warnings, errors));

  // A pasted script may only mention characters in scene cards. Create bank
  // entries for those names so the same validator can be used for both inputs.
  scenes.forEach((scene) => scene.character_names.forEach((name) => {
    if (!knownNames.has(name)) {
      knownNames.add(name);
      characters.push({ id: `character-${characters.length + 1}`, name, visualDescription: '' });
    }
  }));

  const candidate: ProductionScript = {
    title: asString(raw.title ?? raw.name, 'Untitled production').trim() || 'Untitled production',
    aspect_ratio: asString(raw.aspect_ratio ?? raw.aspectRatio, '16:9') as ProductionAspectRatio,
    scenes,
    characters,
  };
  const validation = validateProductionScript(candidate);
  return {
    valid: validation.valid && errors.length === 0,
    errors: [...errors, ...validation.errors],
    warnings: [...warnings, ...validation.warnings],
    script: errors.length === 0 ? candidate : null,
  };
}

function cleanMarkdownLine(line: string): string {
  return line.replace(/^\s*[-*]\s+/, '').replace(/\*\*/g, '').trim();
}

function splitMarkdownField(line: string): { key: string; value: string } | null {
  const clean = cleanMarkdownLine(line).replace(/^#+\s*/, '');
  const match = clean.match(/^([A-Za-z_ ]+?)\s*:\s*(.*)$/);
  if (!match) return null;
  const key = match[1].toLowerCase().replace(/[\s-]+/g, '_');
  const aliases: Record<string, string> = {
    seconds: 'duration',
    duration_seconds: 'duration',
    camera: 'camera_angle',
    camera_angle: 'camera_angle',
    visual: 'visual_prompt',
    visual_prompt: 'visual_prompt',
    prompt: 'visual_prompt',
    ambient: 'ambient_sound',
    ambient_sound: 'ambient_sound',
    sound: 'ambient_sound',
    narration: 'dialogue',
    characters: 'character_names',
    character: 'character_names',
    character_names: 'character_names',
  };
  return { key: aliases[key] || key, value: match[2].trim() };
}

function parseMarkdownScript(input: string): ProductionScriptParseResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  let title = 'Untitled production';
  let aspectRatio = '16:9';
  let inCharacters = false;
  const characters: CharacterProfile[] = [];
  const scenes: ProductionScene[] = [];
  let current: ProductionScene | null = null;
  let currentField: keyof ProductionScene | null = null;

  const finishScene = () => {
    if (!current) return;
    scenes.push(current);
    current = null;
    currentField = null;
  };

  const startScene = (number: number, heading = '') => {
    finishScene();
    current = {
      scene_number: number,
      duration: 5,
      camera_angle: '',
      pacing: '',
      // The heading is a useful fallback when no explicit Visual field exists.
      visual_prompt: heading,
      ambient_sound: '',
      dialogue: '',
      character_names: [],
    };
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const sceneHeading = line.match(/^(?:#{1,6}\s*)?(?:\*\*)?scene\s+(\d+)(?:\s*(?:—|–|-|:)\s*(.*?))?(?:\*\*)?$/i);
    if (sceneHeading) {
      startScene(Number(sceneHeading[1]), sceneHeading[2] || '');
      inCharacters = false;
      continue;
    }

    const titleMatch = line.match(/^(?:#\s*)?title\s*:\s*(.+)$/i);
    if (titleMatch && !current) {
      title = titleMatch[1].trim();
      continue;
    }
    const ratioMatch = line.match(/^(?:#{1,6}\s*)?aspect[_ ]ratio\s*:\s*(.+)$/i);
    if (ratioMatch && !current) {
      aspectRatio = ratioMatch[1].trim();
      continue;
    }
    if (!current && (/^(?:#{1,6}\s*)?characters?\s*:/i.test(line) || /^(?:#{1,6}\s*)?characters?\s*$/i.test(line))) {
      inCharacters = true;
      currentField = null;
      continue;
    }
    if (!current && (/^(?:#{1,6}\s*)?scenes?\s*:/i.test(line) || /^(?:#{1,6}\s*)?scenes?\s*$/i.test(line))) {
      inCharacters = false;
      continue;
    }

    if (inCharacters && !current) {
      const characterLine = cleanMarkdownLine(line);
      const match = characterLine.match(/^([^|]+?)\s*(?:\||,)\s*(?:visual|description|visual_description)\s*:\s*(.+)$/i);
      if (match) {
        const name = match[1].replace(/^name\s*:/i, '').trim();
        characters.push({
          id: `character-${characters.length + 1}`,
          name,
          visualDescription: match[2].trim(),
        });
        continue;
      }
      const nameOnly = characterLine.match(/^(?:name\s*:\s*)?(.+)$/i);
      if (nameOnly && nameOnly[1] && !/^visual\s*:/i.test(nameOnly[1])) {
        const name = nameOnly[1].replace(/\|$/, '').trim();
        if (name) characters.push({ id: `character-${characters.length + 1}`, name, visualDescription: '' });
        continue;
      }
    }

    if (!current) continue;
    // startScene is a closure, so TypeScript cannot track its assignment here.
    const activeScene = current as unknown as ProductionScene;
    const field = splitMarkdownField(line);
    if (field) {
      currentField = field.key as keyof ProductionScene;
      if (field.key === 'duration') {
        const durationText = field.value.replace(/\s*(s|sec|secs|second|seconds)$/i, '').trim();
        const parsed = durationText ? Number(durationText) : Number.NaN;
        if (!Number.isFinite(parsed)) errors.push(`Scene ${activeScene.scene_number}: duration must be a finite number.`);
        const duration = Number.isFinite(parsed) ? clampSceneDuration(parsed) : Number.NaN;
        if (Number.isFinite(parsed) && parsed !== duration) {
          warnings.push(`Scene ${activeScene.scene_number}: duration ${parsed} was clamped to ${duration} seconds.`);
        }
        activeScene.duration = duration;
      } else if (field.key === 'character_names') {
        activeScene.character_names = field.value.split(/\s*[,;&]\s*/).map((v) => v.trim()).filter(Boolean);
      } else if (field.key in activeScene) {
        (activeScene as unknown as Record<string, unknown>)[field.key] = field.value;
      }
      continue;
    }

    // Continuation lines belong to the preceding free-text field.
    if (currentField && currentField !== 'scene_number' && currentField !== 'duration'
      && currentField !== 'character_names') {
      const previous = String((activeScene as unknown as Record<string, unknown>)[currentField] || '');
      (activeScene as unknown as Record<string, unknown>)[currentField] = `${previous}\n${line}`.trim();
    }
  }
  finishScene();

  const knownNames = new Set(characters.map((character) => character.name));
  scenes.forEach((scene) => scene.character_names.forEach((name) => {
    if (!knownNames.has(name)) {
      knownNames.add(name);
      characters.push({ id: `character-${characters.length + 1}`, name, visualDescription: '' });
    }
  }));

  const candidate: ProductionScript = {
    title,
    aspect_ratio: aspectRatio as ProductionAspectRatio,
    characters,
    scenes,
  };
  const validation = validateProductionScript(candidate);
  return {
    valid: validation.valid && errors.length === 0,
    errors: [...errors, ...validation.errors],
    warnings: [...warnings, ...validation.warnings],
    script: errors.length === 0 ? candidate : null,
  };
}

/** Parse either a raw ProductionScript JSON value or a structured Markdown script. */
export function parseProductionScriptInput(input: string): ProductionScriptParseResult {
  const trimmed = input.trim();
  if (!trimmed) return { valid: false, errors: ['Paste a script or JSON first.'], warnings: [], script: null };

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return normalizeJsonScript(JSON.parse(trimmed), []);
    } catch (error) {
      return {
        valid: false,
        errors: [`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
        warnings: [],
        script: null,
      };
    }
  }
  return parseMarkdownScript(trimmed);
}

/** Parse JSON returned by the planner, including an optional { script: ... } wrapper. */
export function parseProductionScriptJson(input: string): ProductionScriptParseResult {
  try {
    const parsed: unknown = JSON.parse(input);
    return normalizeJsonScript(parsed, []);
  } catch (error) {
    return {
      valid: false,
      errors: [`Planner returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
      warnings: [],
      script: null,
    };
  }
}

/** Convenient aliases for callers that prefer guard/parser naming. */
export function isValidProductionScript(value: unknown): value is ProductionScript {
  return validateProductionScript(value).valid;
}
export const parseProductionScript = parseProductionScriptInput;

export function normalizeProductionScript(value: unknown): ProductionScript {
  const result = normalizeJsonScript(value, []);
  if (!result.valid || !result.script) {
    throw new Error(result.errors.join('\n') || 'Invalid production script.');
  }
  return result.script;
}

export const SAMPLE_PRODUCTION_SCRIPT: ProductionScript = {
  title: 'A quiet morning in Port Harcourt',
  aspect_ratio: '16:9',
  characters: [
    { id: 'character-1', name: 'Ada', visualDescription: 'A young Nigerian woman with short natural hair, wearing a mustard yellow jacket.' },
  ],
  scenes: [
    {
      scene_number: 1,
      duration: 5,
      camera_angle: 'Wide establishing shot',
      pacing: 'Slow and contemplative',
      visual_prompt: 'Ada walks along a sunlit street while market stalls open around her.',
      ambient_sound: 'Distant traffic, birds, and light market chatter',
      dialogue: 'The city is waking up.',
      character_names: ['Ada'],
    },
    {
      scene_number: 2,
      duration: 5,
      camera_angle: 'Close-up',
      pacing: 'Gentle push in',
      visual_prompt: 'Ada pauses beside a steaming cup of coffee and looks toward the camera.',
      ambient_sound: 'Soft street ambience',
      dialogue: 'Today will be a good day.',
      character_names: ['Ada'],
    },
  ],
};

export const SAMPLE_SCRIPT_TEMPLATE = `# Title: My short film
Aspect Ratio: 16:9

Characters:
- Name: Ada | Visual: A young woman with short natural hair and a mustard jacket

Scenes:
## Scene 1: A quiet street
Duration: 5
Camera: Wide establishing shot
Pacing: Slow
Visual: Ada walks through a sunlit market.
Ambient sound: Distant traffic and birds
Dialogue: The city is waking up.
Characters: Ada

## Scene 2: A close-up
Duration: 5
Camera: Close-up
Pacing: Gentle push in
Visual: Ada smiles beside a cup of coffee.
Ambient sound: Soft street ambience
Dialogue: Today will be a good day.
Characters: Ada
`;

export const SAMPLE_SCRIPT_JSON = JSON.stringify(SAMPLE_PRODUCTION_SCRIPT, null, 2);

export const PRODUCTION_RATIO_DIMS: Record<ProductionAspectRatio, [number, number]> = {
  '16:9': [1280, 720],
  '3:4': [720, 960],
  '1:1': [960, 960],
};
