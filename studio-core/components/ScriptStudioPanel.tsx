'use client';

import { useEffect, useRef, useState } from 'react';
import CharacterBank from './CharacterBank';
import {
  PRODUCTION_ASPECT_RATIOS,
  SAMPLE_SCRIPT_TEMPLATE,
  isCharacterProfile,
  parseProductionScriptInput,
  validateProductionScript,
  type CharacterProfile,
  type ProductionAspectRatio,
  type ProductionScript,
  type ProductionScriptParseResult,
} from '../types/productionScript';
import { AGNES_DOMAINS, getAgnesBase, type AgnesDomainId } from '../lib/api-domains';
import { planProductionScript } from '../lib/deepseekPlanner';
import { PipelineError, toPipelineError } from '../lib/errors';
import {
  ProductionScriptPipeline,
  PIPELINE_QUEUE_DEFAULT_WAIT_MINUTES,
  PIPELINE_QUEUE_MAX_WAIT_MINUTES,
  PIPELINE_QUEUE_MIN_WAIT_MINUTES,
  clampPipelineQueueWaitMinutes,
  generateSrt,
  hydratePipelineCheckpoint,
  loadPipelineCheckpoint,
  type PipelineCheckpoint,
  type PipelineSceneCheckpoint,
} from '../lib/scriptPipeline';

const DEEPSEEK_STORAGE_KEY = 'deepseek_api_key';
const CHARACTER_STORAGE_KEY = 'bezz_character_bank';
const QUEUE_SETTINGS_STORAGE_KEY = 'bezz_pipeline_queue_settings';

function readLocal(key: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function readCharacters(): CharacterProfile[] {
  const raw = readLocal(CHARACTER_STORAGE_KEY);
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isCharacterProfile) : [];
  } catch {
    return [];
  }
}

function downloadUrl(url: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function formatQueueDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function statusLabel(status: PipelineSceneCheckpoint['status']): string {
  return ({
    pending: 'Pending',
    submitting: 'Submitting',
    polling: 'Rendering',
    retry_wait: 'Waiting to retry',
    downloading: 'Downloading',
    completed: 'Completed',
    failed: 'Failed',
    skipped: 'Skipped',
  } as Record<PipelineSceneCheckpoint['status'], string>)[status];
}

export interface ScriptStudioPanelProps {
  agnesApiKey: string;
  onAgnesApiKeyChange: (key: string) => void;
  domain: AgnesDomainId;
  onDomainChange?: (domain: AgnesDomainId) => void;
  onFirstSuccess?: () => void;
}

/** Dual-input script studio and autonomous production queue UI. */
export default function ScriptStudioPanel({
  agnesApiKey,
  onAgnesApiKeyChange,
  domain,
  onDomainChange,
  onFirstSuccess,
}: Readonly<ScriptStudioPanelProps>) {
  const [inputTab, setInputTab] = useState<'planner' | 'paste'>('planner');
  const [concept, setConcept] = useState('');
  const [sceneCount, setSceneCount] = useState(3);
  const [visualStyle, setVisualStyle] = useState('cinematic realistic photography');
  const [aspectRatio, setAspectRatio] = useState<ProductionAspectRatio>('16:9');
  const [characters, setCharacters] = useState<CharacterProfile[]>([]);
  const [pasteInput, setPasteInput] = useState('');
  const [script, setScript] = useState<ProductionScript | null>(null);
  const [validation, setValidation] = useState<ProductionScriptParseResult | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<PipelineError | null>(null);
  const [engineError, setEngineError] = useState<PipelineError | null>(null);
  const [checkpoint, setCheckpoint] = useState<PipelineCheckpoint | null>(null);
  const [continuity, setContinuity] = useState(false);
  const [persistentQueue, setPersistentQueue] = useState(true);
  const [queueWaitDraft, setQueueWaitDraft] = useState(String(PIPELINE_QUEUE_DEFAULT_WAIT_MINUTES));
  const queueWaitMinutes = clampPipelineQueueWaitMinutes(queueWaitDraft);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [agnesDraft, setAgnesDraft] = useState('');
  const [deepSeekDraft, setDeepSeekDraft] = useState('');
  const [deepSeekKey, setDeepSeekKey] = useState('');
  const [notice, setNotice] = useState('');
  const [bankReady, setBankReady] = useState(false);
  const engineRef = useRef<ProductionScriptPipeline | null>(null);
  const firstSuccessRef = useRef(onFirstSuccess);
  firstSuccessRef.current = onFirstSuccess;

  if (!engineRef.current) {
    engineRef.current = new ProductionScriptPipeline({
      onChange: (next) => setCheckpoint(next),
      onCompleted: () => firstSuccessRef.current?.(),
    });
  }

  useEffect(() => {
    let active = true;
    setDeepSeekKey(readLocal(DEEPSEEK_STORAGE_KEY));
    try {
      const storedQueue = window.localStorage.getItem(QUEUE_SETTINGS_STORAGE_KEY);
      if (storedQueue) {
        const value = JSON.parse(storedQueue) as { persistentQueue?: unknown; queueWaitMinutes?: unknown };
        if (typeof value.persistentQueue === 'boolean') setPersistentQueue(value.persistentQueue);
        if (value.queueWaitMinutes !== undefined) {
          setQueueWaitDraft(String(clampPipelineQueueWaitMinutes(value.queueWaitMinutes)));
        }
      }
    } catch {
      // Invalid or unavailable storage keeps the safe defaults.
    }
    const storedCharacters = readCharacters();
    if (storedCharacters.length) setCharacters(storedCharacters);
    void loadPipelineCheckpoint().then((stored) => {
      if (!active) return;
      if (stored) {
        const restored = hydratePipelineCheckpoint(stored);
        // A refresh never resumes a network run implicitly.
        if (restored.status === 'running') restored.status = 'paused';
        setCheckpoint(restored);
        setScript(restored.script);
        setCharacters(restored.script.characters);
        if (PRODUCTION_ASPECT_RATIOS.includes(restored.script.aspect_ratio)) {
          setAspectRatio(restored.script.aspect_ratio);
        }
        setContinuity(restored.continuity);
      }
      setBankReady(true);
    }).catch(() => {
      if (active) setBankReady(true);
    });
    return () => {
      active = false;
      engineRef.current?.destroy();
    };
  }, []);

  useEffect(() => {
    if (!bankReady || typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(CHARACTER_STORAGE_KEY, JSON.stringify(characters));
    } catch {
      // The bank remains usable for this session when storage is full/blocked.
    }
  }, [bankReady, characters]);

  useEffect(() => {
    if (!bankReady || typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(QUEUE_SETTINGS_STORAGE_KEY, JSON.stringify({
        persistentQueue,
        queueWaitMinutes,
      }));
    } catch {
      // Queue controls still work for this session if storage is blocked.
    }
  }, [bankReady, persistentQueue, queueWaitMinutes]);

  const applyScript = (next: ProductionScript, syncEngine = false) => {
    setScript(next);
    setCharacters(next.characters);
    if (PRODUCTION_ASPECT_RATIOS.includes(next.aspect_ratio)) setAspectRatio(next.aspect_ratio);
    if (syncEngine && checkpoint && checkpoint.status !== 'running') {
      engineRef.current?.syncScript(next);
    }
  };

  const updateScript = (next: ProductionScript) => applyScript(next, true);

  const updateCharacters = (next: CharacterProfile[]) => {
    setCharacters(next);
    if (script) updateScript({ ...script, characters: next });
  };

  const updateScene = (sceneNumber: number, patch: Partial<ProductionScript['scenes'][number]>) => {
    if (!script) return;
    updateScript({
      ...script,
      scenes: script.scenes.map((scene) => Object.is(scene.scene_number, sceneNumber) ? { ...scene, ...patch } : scene),
    });
  };

  const openSettings = () => {
    setAgnesDraft(agnesApiKey);
    setDeepSeekDraft(deepSeekKey);
    setSettingsOpen(true);
  };

  const saveSettings = () => {
    let warning = '';
    try {
      if (agnesDraft.trim() || agnesApiKey) onAgnesApiKeyChange(agnesDraft.trim());
    } catch {
      warning = 'The Agnes key could not be saved; check browser storage permissions.';
    }
    const nextDeepSeekKey = deepSeekDraft.trim();
    setDeepSeekKey(nextDeepSeekKey);
    try {
      if (nextDeepSeekKey) window.localStorage.setItem(DEEPSEEK_STORAGE_KEY, nextDeepSeekKey);
      else window.localStorage.removeItem(DEEPSEEK_STORAGE_KEY);
    } catch {
      warning = 'The DeepSeek key could not be saved to localStorage; it will last for this session only.';
    }
    setSettingsOpen(false);
    setNotice(warning || 'Studio settings saved locally.');
  };

  const copyText = async (text: string, successMessage: string) => {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(text);
      setNotice(successMessage);
    } catch {
      setNotice('Clipboard access is unavailable. Select the text and copy it manually.');
    }
  };

  const handlePlan = async () => {
    setPlanning(true);
    setPlanError(null);
    setEngineError(null);
    try {
      const result = await planProductionScript({
        concept,
        sceneCount,
        visualStyle,
        aspectRatio,
        characters,
      }, deepSeekKey);
      applyScript(result.script);
      setPasteInput(JSON.stringify(result.script, null, 2));
      setValidation({ valid: true, errors: [], warnings: result.warnings, script: result.script });
      setNotice('Script planned. Review and edit the scenes before generating.');
    } catch (error) {
      setPlanError(toPipelineError(error, undefined, 'SCHEMA_PARSE_ERROR'));
    } finally {
      setPlanning(false);
    }
  };

  const handleValidate = () => {
    const result = parseProductionScriptInput(pasteInput);
    setValidation(result);
    if (result.script) applyScript(result.script);
    else setScript(null);
    if (result.valid) setNotice('Script validated. You can edit the scene cards before generating.');
    else setNotice('Fix the highlighted script errors before generating.');
  };

  const runOptions = () => ({
    apiKey: agnesApiKey,
    baseUrl: getAgnesBase(domain),
    continuity,
    persistentQueue,
    queueWaitBudgetMinutes: queueWaitMinutes,
  });

  const startNewRun = async () => {
    if (!script) return;
    const result = validateProductionScript(script);
    if (!result.valid) {
      setValidation({ valid: false, errors: result.errors, warnings: result.warnings, script });
      setEngineError(new PipelineError('SCHEMA_PARSE_ERROR', 'Fix the highlighted script fields before generating.', result.errors.join('\n')));
      return;
    }
    if (!agnesApiKey.trim()) {
      setEngineError(new PipelineError('AUTH_ERROR', 'Add an Agnes API key in Studio settings before generating.'));
      return;
    }
    setEngineError(null);
    setValidation(null);
    try {
      await engineRef.current?.start(result.script || script, runOptions());
    } catch (error) {
      setEngineError(toPipelineError(error));
    }
  };

  const resumeRun = async () => {
    if (!agnesApiKey.trim()) {
      setEngineError(new PipelineError('AUTH_ERROR', 'Add an Agnes API key before resuming.'));
      return;
    }
    setEngineError(null);
    try {
      if (checkpoint) engineRef.current?.restoreCheckpoint(checkpoint, runOptions());
      await engineRef.current?.resume(runOptions());
    } catch (error) {
      setEngineError(toPipelineError(error));
    }
  };

  const handleGenerate = () => {
    if (checkpoint?.status === 'paused') void resumeRun();
    else void startNewRun();
  };

  const handleStop = () => {
    engineRef.current?.stop();
    setEngineError(null);
    setNotice('Run stopped. You can resume, retry, edit, or skip the current scene.');
  };

  const handleRetry = (sceneNumber: number, edited: boolean) => {
    if (!script || !checkpoint) return;
    const scene = script.scenes.find((item) => item.scene_number === sceneNumber);
    if (!scene) return;
    engineRef.current?.restoreCheckpoint(checkpoint, runOptions());
    engineRef.current?.syncScript(script);
    void engineRef.current?.retryScene(sceneNumber, edited ? scene.visual_prompt : undefined)
      .catch((error: unknown) => setEngineError(toPipelineError(error, sceneNumber)));
  };

  const handleSkip = (sceneNumber: number) => {
    if (!script || !checkpoint) return;
    engineRef.current?.restoreCheckpoint(checkpoint, runOptions());
    engineRef.current?.syncScript(script);
    void engineRef.current?.skipScene(sceneNumber)
      .catch((error: unknown) => setEngineError(toPipelineError(error, sceneNumber)));
  };

  const debugLog = () => {
    if (!checkpoint) return '';
    const lines = checkpoint.logs.map((entry) => {
      const time = new Date(entry.timestamp).toLocaleTimeString();
      const scene = entry.sceneNumber ? ` Scene ${entry.sceneNumber}:` : '';
      return `[${time}]${scene} ${entry.message}${entry.technicalDetail ? `\n  ${entry.technicalDetail}` : ''}`;
    });
    if (checkpoint.error) lines.push(`ERROR ${checkpoint.error.code}: ${checkpoint.error.technicalDetail}`);
    return lines.join('\n');
  };

  const scriptValidation = script ? validateProductionScript(script) : null;
  const isRunning = checkpoint?.status === 'running';
  const currentError = checkpoint?.error || engineError || planError;
  const renderedSceneNumbers = checkpoint?.scenes
    .filter((scene) => scene.status === 'completed' && !!scene.blob)
    .map((scene) => scene.sceneNumber) || [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-ink">Script Studio</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Plan or paste a complete script, then generate every scene and assemble the film in one click.
          </p>
        </div>
        <button type="button" onClick={openSettings} className="btn-secondary px-3 py-2 text-xs">
          Studio settings
          <span className={`ml-2 inline-block h-2 w-2 rounded-full ${agnesApiKey ? 'bg-success' : 'bg-danger'}`} aria-hidden="true" />
        </button>
      </div>

      <section className="card-surface rounded-2xl p-4 sm:p-5">
        <div className="flex gap-1 rounded-xl bg-paper-2 p-1" role="tablist" aria-label="Script input method">
          <button
            type="button"
            role="tab"
            aria-selected={inputTab === 'planner'}
            onClick={() => setInputTab('planner')}
            className={`flex-1 rounded-lg px-3 py-2 text-xs font-medium ${inputTab === 'planner' ? 'bg-paper-3 text-ink' : 'text-muted'}`}
          >
            DeepSeek AI Planner
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inputTab === 'paste'}
            onClick={() => setInputTab('paste')}
            className={`flex-1 rounded-lg px-3 py-2 text-xs font-medium ${inputTab === 'paste' ? 'bg-paper-3 text-ink' : 'text-muted'}`}
          >
            Direct Full-Script Paste
          </button>
        </div>

        {inputTab === 'planner' ? (
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="text-xs text-muted sm:col-span-2">
              Story concept / idea
              <textarea
                value={concept}
                onChange={(event) => setConcept(event.target.value)}
                rows={4}
                placeholder="A grounded coming-of-age story set in Port Harcourt, following one character over a single morning…"
                className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
              />
            </label>
            <label className="text-xs text-muted">
              Target scene count (1–20)
              <input
                type="number" min={1} max={20} value={sceneCount}
                onChange={(event) => setSceneCount(Math.max(1, Math.min(20, Number(event.target.value) || 1)))}
                className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
              />
            </label>
            <label className="text-xs text-muted">
              Visual style
              <input
                value={visualStyle}
                onChange={(event) => setVisualStyle(event.target.value)}
                className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
              />
            </label>
            <label className="text-xs text-muted">
              Aspect ratio
              <select
                value={aspectRatio}
                onChange={(event) => setAspectRatio(event.target.value as ProductionAspectRatio)}
                className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
              >
                {PRODUCTION_ASPECT_RATIOS.map((ratio) => <option key={ratio} value={ratio}>{ratio}</option>)}
              </select>
              <span className="mt-1 block text-[11px] text-muted">9:16 is intentionally excluded because of the Agnes Flash rotation bug.</span>
            </label>
            <div className="flex items-end">
              <button
                type="button"
                onClick={() => void handlePlan()}
                disabled={planning || isRunning || !concept.trim()}
                className="btn-primary w-full px-4 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50"
              >
                {planning ? 'Planning script…' : 'Plan with DeepSeek'}
              </button>
            </div>
            <p className="text-[11px] leading-relaxed text-muted sm:col-span-2">
              {deepSeekKey ? 'DeepSeek key saved in this browser.' : 'Add a DeepSeek key in Studio settings to use the optional planner.'} Character reference images are not sent to DeepSeek.
            </p>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <label className="block text-xs text-muted">
              ProductionScript JSON or structured Markdown/text
              <textarea
                value={pasteInput}
                onChange={(event) => setPasteInput(event.target.value)}
                rows={14}
                placeholder={'# Title: My film\nAspect Ratio: 16:9\n\nScenes:\n## Scene 1\nDuration: 5\nCamera: Wide shot\nPacing: Slow\nVisual: ...'}
                className="mt-1 w-full resize-y rounded-lg border border-rule bg-paper px-3 py-2 font-mono text-xs leading-relaxed text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => void copyText(SAMPLE_SCRIPT_TEMPLATE, 'Sample script template copied.')} className="btn-secondary px-3 py-2 text-xs">Copy Sample Script Template</button>
              <button type="button" onClick={() => setPasteInput(SAMPLE_SCRIPT_TEMPLATE)} className="btn-secondary px-3 py-2 text-xs">Load Sample</button>
              <button type="button" onClick={handleValidate} className="btn-primary px-3 py-2 text-xs">Validate &amp; Preview Scenes</button>
            </div>
          </div>
        )}
      </section>

      <CharacterBank characters={characters} onChange={updateCharacters} disabled={isRunning || planning} />

      {validation && (validation.errors.length > 0 || validation.warnings.length > 0) && (
        <div className={`rounded-xl border p-4 text-xs ${validation.errors.length ? 'border-danger/30 bg-danger/10 text-danger' : 'border-warning/30 bg-warning/10 text-warning'}`} role="alert">
          {validation.errors.length > 0 && <p className="font-semibold">Script formatting errors</p>}
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {validation.errors.map((error) => <li key={error}>{error}</li>)}
            {validation.warnings.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>
        </div>
      )}

      {script && (
        <section className="card-surface rounded-2xl p-4 sm:p-5" aria-label="Editable production script">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex-1">
              <label className="text-xs text-muted" htmlFor="production-script-title">Script title</label>
              <input
                id="production-script-title"
                value={script.title}
                disabled={isRunning}
                onChange={(event) => updateScript({ ...script, title: event.target.value })}
                className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
              />
            </div>
            <label className="text-xs text-muted">
              Aspect ratio
              <select
                value={script.aspect_ratio}
                disabled={isRunning}
                onChange={(event) => updateScript({ ...script, aspect_ratio: event.target.value as ProductionAspectRatio })}
                className="mt-1 block rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
              >
                {!PRODUCTION_ASPECT_RATIOS.includes(script.aspect_ratio) && <option value={script.aspect_ratio}>{script.aspect_ratio} (invalid)</option>}
                {PRODUCTION_ASPECT_RATIOS.map((ratio) => <option key={ratio} value={ratio}>{ratio}</option>)}
              </select>
            </label>
          </div>
          {scriptValidation && !scriptValidation.valid && (
            <ul className="mt-3 list-disc space-y-1 pl-4 text-xs text-danger">
              {scriptValidation.errors.map((error) => <li key={error}>{error}</li>)}
            </ul>
          )}

          <div className="mt-4 space-y-3">
            {script.scenes.map((scene, sceneIndex) => (
              <article key={`${scene.scene_number}-${sceneIndex}`} className="rounded-xl border border-rule bg-paper p-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-ink">Scene {Number.isFinite(scene.scene_number) ? scene.scene_number : sceneIndex + 1}</h3>
                  <span className="text-[11px] text-muted">{checkpoint?.scenes.find((state) => state.sceneNumber === scene.scene_number) ? statusLabel(checkpoint.scenes.find((state) => state.sceneNumber === scene.scene_number)!.status) : 'Draft'}</span>
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="text-xs text-muted">Duration (4–12s)
                    <input
                      type="number" min={4} max={12} step={0.5} value={Number.isFinite(scene.duration) ? scene.duration : ''} disabled={isRunning}
                      onChange={(event) => updateScene(scene.scene_number, { duration: Number(event.target.value) })}
                      className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
                    />
                  </label>
                  <label className="text-xs text-muted">Camera angle
                    <input value={scene.camera_angle} disabled={isRunning} onChange={(event) => updateScene(scene.scene_number, { camera_angle: event.target.value })} className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none" />
                  </label>
                  <label className="text-xs text-muted">Pacing
                    <input value={scene.pacing} disabled={isRunning} onChange={(event) => updateScene(scene.scene_number, { pacing: event.target.value })} className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none" />
                  </label>
                  <label className="text-xs text-muted">Characters (comma separated)
                    <input value={scene.character_names.join(', ')} disabled={isRunning} onChange={(event) => updateScene(scene.scene_number, { character_names: event.target.value.split(',').map((name) => name.trim()).filter(Boolean) })} className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none" />
                  </label>
                  <label className="text-xs text-muted sm:col-span-2">Visual prompt
                    <textarea value={scene.visual_prompt} disabled={isRunning} onChange={(event) => updateScene(scene.scene_number, { visual_prompt: event.target.value })} rows={3} className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none" />
                  </label>
                  <label className="text-xs text-muted">Ambient sound cue
                    <input value={scene.ambient_sound} disabled={isRunning} onChange={(event) => updateScene(scene.scene_number, { ambient_sound: event.target.value })} className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none" />
                  </label>
                  <label className="text-xs text-muted">Dialogue / SRT line
                    <input value={scene.dialogue} disabled={isRunning} onChange={(event) => updateScene(scene.scene_number, { dialogue: event.target.value })} className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none" />
                  </label>
                </div>
              </article>
            ))}
          </div>

          <label className="mt-4 flex items-center gap-2 text-xs text-ink-2">
            <input type="checkbox" checked={continuity} disabled={isRunning} onChange={(event) => setContinuity(event.target.checked)} className="rounded border-rule" />
            Chain each scene from the previous scene&apos;s last frame when available
          </label>

          <details className="mt-4 overflow-hidden rounded-xl border border-rule bg-paper-2">
            <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-ink-2">Queue &amp; Retry Settings</summary>
            <div className="grid gap-3 border-t border-rule p-3 sm:grid-cols-2">
              <label className="flex items-start gap-2 text-xs text-ink-2">
                <input
                  type="checkbox"
                  checked={persistentQueue}
                  disabled={isRunning}
                  onChange={(event) => setPersistentQueue(event.target.checked)}
                  className="mt-0.5 rounded border-rule"
                />
                <span><span className="font-medium">Persistent Queue Mode</span><span className="mt-1 block text-[11px] leading-relaxed text-muted">Keep retrying busy Agnes submissions during the queue wait budget.</span></span>
              </label>
              <label className="text-xs text-muted">
                Maximum queue wait (minutes)
                <input
                  type="number"
                  min={PIPELINE_QUEUE_MIN_WAIT_MINUTES}
                  max={PIPELINE_QUEUE_MAX_WAIT_MINUTES}
                  value={queueWaitDraft}
                  disabled={isRunning}
                  onChange={(event) => setQueueWaitDraft(event.target.value)}
                  onBlur={() => setQueueWaitDraft(String(queueWaitMinutes))}
                  className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none"
                />
                <span className="mt-1 block text-[11px]">Choose 10–90 minutes. Default: 45.</span>
              </label>
              <p className="text-[11px] leading-relaxed text-muted sm:col-span-2">Only time waiting for submission acceptance counts. Rendering and polling do not consume this budget. Settings apply to the next run while a queue is active.</p>
            </div>
          </details>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleGenerate}
              disabled={isRunning || planning || !script}
              className="btn-primary px-4 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isRunning ? 'Generating Complete Video…' : checkpoint?.status === 'paused' ? `Resume from Scene ${checkpoint.currentScene}` : 'Generate Complete Video'}
            </button>
            {checkpoint?.status === 'paused' && (
              <button type="button" onClick={() => void startNewRun()} disabled={isRunning} className="btn-secondary px-4 py-2.5 text-sm">Start New Run</button>
            )}
            {isRunning && <button type="button" onClick={() => engineRef.current?.pause()} className="btn-secondary px-4 py-2.5 text-sm">Pause Queue</button>}
            {isRunning && <button type="button" onClick={handleStop} className="btn-secondary px-4 py-2.5 text-sm text-danger">Stop Run</button>}
          </div>
          {!agnesApiKey && <p className="mt-2 text-xs text-warning">An Agnes API key is required before generation. Open Studio settings to add one.</p>}
        </section>
      )}

      {currentError && (
        <div className="rounded-xl border border-danger/30 bg-danger/10 p-4" role="alert">
          <p className="text-sm font-semibold text-danger">{currentError.userMessage}</p>
          <p className="mt-1 text-xs text-danger/80">{currentError.code}{currentError.sceneNumber ? ` · Scene ${currentError.sceneNumber}` : ''}</p>
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-danger/80">Raw technical error log</summary>
            <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-paper p-3 font-mono text-[11px] text-ink-2">{currentError.technicalDetail}</pre>
          </details>
        </div>
      )}

      {checkpoint && (
        <section className="space-y-4" aria-label="Production execution">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rule bg-paper-2 p-3">
            <div>
              <p className="text-sm font-medium text-ink">Execution status: {checkpoint.status}</p>
              <p className="mt-0.5 text-xs text-muted">
                {checkpoint.scenes.filter((scene) => scene.status === 'completed').length}/{checkpoint.script.scenes.length} scenes checkpointed
                {checkpoint.currentScene ? ` · Current scene ${checkpoint.currentScene}` : ''}
              </p>
            </div>
            <span className={`badge-mono ${checkpoint.status === 'completed' ? 'text-success' : checkpoint.status === 'paused' ? 'text-warning' : 'text-accent'}`}>{checkpoint.status}</span>
          </div>

          {isRunning && !checkpoint.retry && (
            <p role="status" className="text-xs text-muted">Queue status: active · scenes are processed sequentially; rendering time is tracked separately from queue wait.</p>
          )}

          {checkpoint.retry && (
            <div role="status" className="rounded-xl border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
              {checkpoint.retry.phase ? (
                <div className="space-y-1">
                  <p className="font-medium">Persistent queue active · Scene {checkpoint.retry.sceneNumber}</p>
                  <p>Burst attempt {checkpoint.retry.burstAttempt || 0} of {checkpoint.retry.burstAttemptLimit || checkpoint.retry.maxAttempts}</p>
                  <p>
                    {checkpoint.retry.phase === 'cooldown'
                      ? `Cooldown — next burst in ${checkpoint.retry.remainingSeconds}s.`
                      : `Next submission attempt in ${checkpoint.retry.remainingSeconds}s.`}
                  </p>
                  <p>Queue wait: {formatQueueDuration(checkpoint.retry.elapsedWaitMs || 0)} / Total budget: {formatQueueDuration(checkpoint.retry.waitBudgetMs || 0)}</p>
                  <p>Remaining queue budget: {formatQueueDuration(checkpoint.retry.remainingWaitMs || 0)}</p>
                </div>
              ) : (
                <p>{checkpoint.retry.code === 'RATE_LIMIT' ? 'Rate limited by Agnes API.' : 'Network interrupted.'} Retrying Scene {checkpoint.retry.sceneNumber} in {checkpoint.retry.remainingSeconds}s (Attempt {checkpoint.retry.attempt}/{checkpoint.retry.maxAttempts})…</p>
              )}
            </div>
          )}

          {checkpoint.status === 'paused' && checkpoint.error?.code === 'FFMPEG_STITCH_ERROR' && (
            <button type="button" onClick={() => void resumeRun()} className="btn-primary px-4 py-2 text-sm">Retry Final Assembly</button>
          )}

          <div className="space-y-3">
            {checkpoint.script.scenes.map((scene) => {
              const state = checkpoint.scenes.find((item) => item.sceneNumber === scene.scene_number);
              if (!state) return null;
              const recovery = state.status === 'failed' || (checkpoint.status === 'paused' && checkpoint.currentScene === scene.scene_number && state.status !== 'completed' && state.status !== 'skipped');
              return (
                <article key={scene.scene_number} className="rounded-xl border border-rule bg-paper p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-ink">Scene {scene.scene_number}</h3>
                    <span className={`text-xs ${state.status === 'failed' ? 'text-danger' : state.status === 'completed' ? 'text-success' : 'text-muted'}`}>{statusLabel(state.status)}{state.progress !== undefined ? ` · ${Math.round(state.progress)}%` : ''}</span>
                  </div>
                  {state.videoUrl && <video src={state.videoUrl} controls preload="metadata" className="mt-3 max-h-72 w-full rounded-lg bg-black" />}
                  {state.error && (
                    <div className="mt-3 rounded-lg border border-danger/20 bg-danger/5 p-2 text-xs text-danger">
                      <p>{state.error.userMessage}</p>
                      <details className="mt-1"><summary className="cursor-pointer">Technical detail</summary><pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[10px]">{state.error.technicalDetail}</pre></details>
                    </div>
                  )}
                  {recovery && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" onClick={() => handleRetry(scene.scene_number, false)} className="btn-primary px-3 py-1.5 text-xs">Retry Scene {scene.scene_number}</button>
                      <button type="button" onClick={() => handleRetry(scene.scene_number, true)} className="btn-secondary px-3 py-1.5 text-xs">Edit Scene {scene.scene_number} Prompt &amp; Retry</button>
                      <button type="button" onClick={() => handleSkip(scene.scene_number)} className="btn-secondary px-3 py-1.5 text-xs text-warning">Skip Scene {scene.scene_number} &amp; Continue</button>
                    </div>
                  )}
                  {state.status === 'completed' && state.videoUrl && (
                    <a href={state.videoUrl} download={`scene-${scene.scene_number}.mp4`} className="mt-2 inline-block text-xs text-accent hover:underline">Download scene {scene.scene_number}</a>
                  )}
                </article>
              );
            })}
          </div>

          {checkpoint.finalVideoUrl && (
            <div className="rounded-xl border border-success/30 bg-success/5 p-4">
              <h3 className="text-base font-semibold text-ink">Completed film</h3>
              <video src={checkpoint.finalVideoUrl} controls autoPlay className="mt-3 w-full rounded-xl bg-black" />
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => downloadUrl(checkpoint.finalVideoUrl!, `production-${Date.now()}.mp4`)} className="btn-primary px-3 py-2 text-xs">Download MP4</button>
                <button
                  type="button"
                  onClick={() => {
                    const text = checkpoint.subtitleText || generateSrt(checkpoint.script, renderedSceneNumbers);
                    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-subrip' }));
                    downloadUrl(url, 'production.srt');
                    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                  }}
                  className="btn-secondary px-3 py-2 text-xs"
                >
                  Download SRT
                </button>
              </div>
              {checkpoint.scenes.some((scene) => scene.status === 'skipped') && <p className="mt-2 text-xs text-warning">Skipped scenes are omitted from this MP4 and its subtitle timeline.</p>}
            </div>
          )}

          <details className="overflow-hidden rounded-xl border border-rule bg-paper" open={isRunning}>
            <summary className="flex cursor-pointer items-center justify-between px-3 py-2 text-sm font-medium text-ink-2">
              Live Execution Console
              <span className="text-xs font-normal text-muted" onClick={(event) => event.stopPropagation()}><button type="button" onClick={() => void copyText(debugLog(), 'Debug log copied.')} className="text-accent hover:underline">Copy Debug Log</button></span>
            </summary>
            <div className="max-h-80 overflow-auto border-t border-rule p-3 font-mono text-[11px] leading-relaxed">
              {checkpoint.logs.length === 0 ? <p className="text-muted">No execution events yet.</p> : checkpoint.logs.map((entry) => (
                <div key={entry.id} className="mb-2 border-b border-rule/40 pb-2 last:border-0">
                  <span className="text-muted">[{new Date(entry.timestamp).toLocaleTimeString()}]</span>{' '}
                  <span className={entry.level === 'error' ? 'text-danger' : entry.level === 'success' ? 'text-success' : entry.level === 'warn' ? 'text-warning' : 'text-ink-2'}>
                    {entry.sceneNumber ? `Scene ${entry.sceneNumber}: ` : ''}{entry.message}
                  </span>
                  {entry.technicalDetail && <pre className="mt-1 whitespace-pre-wrap break-all text-muted">{entry.technicalDetail}</pre>}
                </div>
              ))}
            </div>
          </details>
        </section>
      )}

      {notice && <p role="status" className="text-xs text-success">{notice}</p>}

      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label="Studio settings">
          <div className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-2xl border border-rule bg-paper-2 p-5 shadow-xl">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-ink">Studio settings</h2>
              <button type="button" onClick={() => setSettingsOpen(false)} className="text-sm text-muted hover:text-ink" aria-label="Close settings">Close</button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-muted">Both API keys are stored only in this browser&apos;s localStorage. No key is hardcoded or saved by a server.</p>
            <div className="mt-4 space-y-4">
              <label className="block text-xs text-muted">Agnes API key
                <input type="password" value={agnesDraft} onChange={(event) => setAgnesDraft(event.target.value)} autoComplete="off" className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 font-mono text-sm text-ink focus:border-accent/70 focus:outline-none" />
              </label>
              <label className="block text-xs text-muted">DeepSeek API key (optional)
                <input type="password" value={deepSeekDraft} onChange={(event) => setDeepSeekDraft(event.target.value)} autoComplete="off" className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 font-mono text-sm text-ink focus:border-accent/70 focus:outline-none" />
              </label>
              <label className="block text-xs text-muted">Agnes API domain
                <select value={domain} onChange={(event) => onDomainChange?.(event.target.value as AgnesDomainId)} className="mt-1 w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink focus:border-accent/70 focus:outline-none">
                  {AGNES_DOMAINS.map((item) => <option key={item.id} value={item.id}>{item.base}</option>)}
                </select>
              </label>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setSettingsOpen(false)} className="btn-secondary px-4 py-2 text-sm">Cancel</button>
              <button type="button" onClick={saveSettings} className="btn-primary px-4 py-2 text-sm">Save Settings</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
