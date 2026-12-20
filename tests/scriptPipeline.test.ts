import { describe, expect, it } from 'vitest';
import {
  SAMPLE_PRODUCTION_SCRIPT,
  type ProductionScript,
} from '../studio-core/types/productionScript';
import {
  buildScenePrompt,
  createPipelineCheckpoint,
  formatSrtTimestamp,
  generateSrt,
} from '../studio-core/lib/scriptPipeline';

const script = SAMPLE_PRODUCTION_SCRIPT as ProductionScript;

describe('production pipeline pure helpers', () => {
  it('combines camera, pacing, text-only character descriptions, visuals, and ambience', () => {
    const prompt = buildScenePrompt(script, script.scenes[0]);
    expect(prompt).toContain('[Wide establishing shot]');
    expect(prompt).toContain('Slow and contemplative');
    expect(prompt).toContain('Ada: A young Nigerian woman');
    expect(prompt).toContain('Ambient sound cue: Distant traffic');
  });

  it('does not duplicate a character description when a reference image is attached', () => {
    const withImage: ProductionScript = {
      ...script,
      characters: [{ ...script.characters[0], referenceImageDataUrl: 'data:image/png;base64,AA==' }],
    };
    const prompt = buildScenePrompt(withImage, withImage.scenes[0]);
    expect(prompt).not.toContain('Character consistency');
    expect(prompt).toContain('Ada walks');
  });

  it('formats SRT timestamps and omits skipped scenes from the timeline', () => {
    expect(formatSrtTimestamp(65.25)).toBe('00:01:05,250');
    const text = generateSrt(script, [2]);
    expect(text).toContain('00:00:00,000 --> 00:00:05,000');
    expect(text).toContain('Today will be a good day.');
    expect(text).not.toContain('The city is waking up.');
  });

  it('creates independent pending checkpoints for every scene', () => {
    const checkpoint = createPipelineCheckpoint(script);
    expect(checkpoint.scenes.map((scene) => scene.sceneNumber)).toEqual([1, 2]);
    expect(checkpoint.scenes.every((scene) => scene.status === 'pending')).toBe(true);
    expect(checkpoint.status).toBe('idle');
  });
});
