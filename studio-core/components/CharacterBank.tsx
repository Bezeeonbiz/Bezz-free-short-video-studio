'use client';

import { useId, useState } from 'react';
import type { CharacterProfile } from '../types/productionScript';
import { fileToResizedDataUrl } from '../lib/image-file';

const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_FILE_BYTES = 12 * 1024 * 1024;

function characterId(): string {
  return globalThis.crypto?.randomUUID?.() || `character-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface CharacterBankProps {
  characters: CharacterProfile[];
  onChange: (characters: CharacterProfile[]) => void;
  disabled?: boolean;
}

/** Character reference bank with browser-only image normalization. */
export default function CharacterBank({
  characters,
  onChange,
  disabled = false,
}: Readonly<CharacterBankProps>) {
  const id = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [referenceImageDataUrl, setReferenceImageDataUrl] = useState<string | null>();
  const [imageName, setImageName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const resetDraft = () => {
    setName('');
    setDescription('');
    setReferenceImageDataUrl(undefined);
    setImageName('');
    setEditingId(null);
    setError('');
  };

  const handleImage = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    if (!ACCEPTED_TYPES.includes(file.type)) {
      setError('Choose a PNG, JPG, or WebP image.');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError('Choose an image smaller than 12 MB.');
      return;
    }
    setBusy(true);
    try {
      const dataUrl = await fileToResizedDataUrl(file, 1024);
      setReferenceImageDataUrl(dataUrl);
      setImageName(file.name);
    } catch (uploadError) {
      setError(`The image could not be processed: ${uploadError instanceof Error ? uploadError.message : String(uploadError)}`);
    } finally {
      setBusy(false);
    }
  };

  const saveCharacter = () => {
    if (!name.trim() || !description.trim()) {
      setError('Name and visual description are required.');
      return;
    }
    setError('');
    if (editingId) {
      onChange(characters.map((character) => {
        if (character.id !== editingId) return character;
        const updated: CharacterProfile = {
          ...character,
          name: name.trim(),
          visualDescription: description.trim(),
        };
        if (referenceImageDataUrl === null) delete updated.referenceImageDataUrl;
        else if (referenceImageDataUrl) updated.referenceImageDataUrl = referenceImageDataUrl;
        return updated;
      }));
    } else {
      onChange([...characters, {
        id: characterId(),
        name: name.trim(),
        visualDescription: description.trim(),
        ...(referenceImageDataUrl ? { referenceImageDataUrl } : {}),
      }]);
    }
    resetDraft();
  };

  const editCharacter = (character: CharacterProfile) => {
    setEditingId(character.id);
    setName(character.name);
    setDescription(character.visualDescription);
    setReferenceImageDataUrl(undefined);
    setImageName(character.referenceImageDataUrl ? 'Saved reference image' : '');
    setError('');
  };

  const editingCharacter = editingId
    ? characters.find((character) => character.id === editingId)
    : undefined;
  const previewReferenceImage = referenceImageDataUrl === null
    ? ''
    : referenceImageDataUrl || editingCharacter?.referenceImageDataUrl || '';

  return (
    <section className="rounded-xl border border-rule bg-paper p-4" aria-labelledby={`${id}-title`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id={`${id}-title`} className="text-sm font-semibold text-ink">Character Reference Bank</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            Reference images stay in your browser. Images are resized to a maximum of 1024px before use.
          </p>
        </div>
        <span className="badge-mono shrink-0">{characters.length}</span>
      </div>

      <div className="mt-4 grid gap-3">
        <label className="block text-xs text-muted" htmlFor={`${id}-name`}>
          Name
          <input
            id={`${id}-name`}
            value={name}
            disabled={disabled || busy}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Ada"
            className="mt-1 w-full rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
          />
        </label>
        <label className="block text-xs text-muted" htmlFor={`${id}-description`}>
          Visual description
          <textarea
            id={`${id}-description`}
            value={description}
            disabled={disabled || busy}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Hair, clothing, face, wardrobe, and other consistent visual details"
            rows={3}
            className="mt-1 w-full resize-y rounded-lg border border-rule bg-paper-2 px-3 py-2 text-sm text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
          />
        </label>
        <div>
          <label className="block text-xs text-muted" htmlFor={`${id}-image`}>
            Reference image (optional)
            <input
              id={`${id}-image`}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={disabled || busy}
              onChange={(event) => { void handleImage(event.target.files?.[0]); }}
              className="mt-1 block w-full text-xs text-ink-2 file:mr-3 file:rounded-lg file:border file:border-rule file:bg-paper-3 file:px-3 file:py-2 file:text-xs file:text-ink hover:file:border-accent/50"
            />
          </label>
          {imageName && <p className="mt-1 text-[11px] text-muted">{imageName}</p>}
          {previewReferenceImage && (
            <div className="mt-2 flex items-center gap-3 rounded-lg border border-rule bg-paper-2 p-2">
              <img src={previewReferenceImage} alt="Character reference preview" className="h-16 w-16 rounded-md object-cover" />
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => { setReferenceImageDataUrl(null); setImageName(''); }}
                className="text-xs text-danger hover:underline"
              >
                Remove image
              </button>
            </div>
          )}
        </div>
        {error && <p role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={saveCharacter}
            disabled={disabled || busy || !name.trim() || !description.trim()}
            className="btn-primary px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? 'Processing image…' : editingId ? 'Save character changes' : 'Add to Character Bank'}
          </button>
          {editingId && (
            <button type="button" onClick={resetDraft} className="btn-secondary px-3 py-2 text-xs">Cancel edit</button>
          )}
        </div>
      </div>

      {characters.length > 0 && (
        <ul className="mt-4 space-y-2 border-t border-rule pt-3">
          {characters.map((character) => (
            <li key={character.id} className="flex items-start gap-3 rounded-lg border border-rule bg-paper-2 p-3">
              {character.referenceImageDataUrl ? (
                <img src={character.referenceImageDataUrl} alt="" className="h-12 w-12 shrink-0 rounded-md object-cover" />
              ) : (
                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-accent/10 text-xs font-semibold text-accent" aria-hidden="true">
                  {character.name.slice(0, 1).toUpperCase()}
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-ink">{character.name}</p>
                <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted">{character.visualDescription}</p>
                <p className="mt-1 text-[10px] text-muted">{character.referenceImageDataUrl ? 'Reference image attached' : 'Text description will be injected'}</p>
              </div>
              <div className="flex shrink-0 gap-2">
                <button type="button" disabled={disabled} onClick={() => editCharacter(character)} className="text-xs text-accent hover:underline">Edit</button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    onChange(characters.filter((item) => item.id !== character.id));
                    if (editingId === character.id) resetDraft();
                  }}
                  className="text-xs text-danger hover:underline"
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
