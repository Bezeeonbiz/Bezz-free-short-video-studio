import { describe, expect, it } from 'vitest';
import {
  SAMPLE_PRODUCTION_SCRIPT,
  SAMPLE_SCRIPT_TEMPLATE,
  parseProductionScriptInput,
  validateProductionScript,
} from '../studio-core/types/productionScript';

 describe('production script schema and parsers', () => {
  it('accepts the complete sample script', () => {
    const result = validateProductionScript(SAMPLE_PRODUCTION_SCRIPT);
    expect(result.valid).toBe(true);
    expect(result.script).toEqual(SAMPLE_PRODUCTION_SCRIPT);
  });

  it('parses the structured Markdown template into the same scene state', () => {
    const result = parseProductionScriptInput(SAMPLE_SCRIPT_TEMPLATE);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.script?.title).toBe('My short film');
    expect(result.script?.scenes).toHaveLength(2);
    expect(result.script?.scenes[0]).toMatchObject({
      scene_number: 1,
      duration: 5,
      camera_angle: 'Wide establishing shot',
      character_names: ['Ada'],
      dialogue: 'The city is waking up.',
    });
    expect(result.script?.characters[0]).toMatchObject({ name: 'Ada' });
  });

  it('clamps durations with a visible warning', () => {
    const result = parseProductionScriptInput(`# Title: Clamp\nAspect Ratio: 16:9\nScenes:\n## Scene 1\nDuration: 20\nCamera: Wide\nPacing: Slow\nVisual: A street\nCharacters: Ada`);
    expect(result.valid).toBe(true);
    expect(result.script?.scenes[0].duration).toBe(12);
    expect(result.warnings.join(' ')).toContain('clamped');
  });

  it('rejects unsafe ratios and invalid scene fields clearly', () => {
    const raw = {
      ...SAMPLE_PRODUCTION_SCRIPT,
      aspect_ratio: '9:16' as const,
      scenes: [{ ...SAMPLE_PRODUCTION_SCRIPT.scenes[0], duration: 2 }],
    };
    const strict = validateProductionScript(raw);
    expect(strict.valid).toBe(false);
    expect(strict.errors.join(' ')).toContain('9:16');
    expect(strict.errors.join(' ')).toContain('between 4 and 12');

    const parsed = parseProductionScriptInput(JSON.stringify(raw));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join(' ')).toContain('9:16');
    expect(parsed.script?.scenes[0].duration).toBe(4);
  });

  it('reports malformed JSON instead of silently treating it as Markdown', () => {
    const result = parseProductionScriptInput('{"title": broken}');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('Invalid JSON');
  });

  it('does not silently accept invalid numeric fields', () => {
    const json = parseProductionScriptInput(JSON.stringify({
      ...SAMPLE_PRODUCTION_SCRIPT,
      scenes: [{ ...SAMPLE_PRODUCTION_SCRIPT.scenes[0], duration: 'not-a-number' }],
    }));
    expect(json.valid).toBe(false);
    expect(json.errors.join(' ')).toContain('duration must be a finite number');

    const markdown = parseProductionScriptInput('Scenes:\n## Scene 1\nDuration: nope\nCamera: Wide\nPacing: Slow\nVisual: A street');
    expect(markdown.valid).toBe(false);
    expect(markdown.errors.join(' ')).toContain('duration must be a finite number');
  });
});
