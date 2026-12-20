import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ScriptStudioPanel from '../studio-core/components/ScriptStudioPanel';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ScriptStudioPanel', () => {
  it('loads the sample Markdown into editable scene cards', async () => {
    render(<ScriptStudioPanel agnesApiKey="agnes-key" onAgnesApiKeyChange={vi.fn()} domain="com" />);
    await userEvent.click(screen.getByRole('tab', { name: 'Direct Full-Script Paste' }));
    await userEvent.click(screen.getByRole('button', { name: 'Load Sample' }));
    await userEvent.click(screen.getByRole('button', { name: 'Validate & Preview Scenes' }));

    expect(await screen.findByDisplayValue('My short film')).toBeInTheDocument();
    expect(screen.getAllByText('Scene 1').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Generate Complete Video' })).toBeEnabled();
  });

  it('saves both provider keys through the unified local settings drawer', async () => {
    const onAgnesApiKeyChange = vi.fn();
    render(<ScriptStudioPanel agnesApiKey="old-agnes" onAgnesApiKeyChange={onAgnesApiKeyChange} domain="com" />);
    await userEvent.click(screen.getByRole('button', { name: /Studio settings/ }));
    const agnesInput = screen.getByLabelText('Agnes API key');
    const deepSeekInput = screen.getByLabelText('DeepSeek API key (optional)');
    await userEvent.clear(agnesInput);
    await userEvent.type(agnesInput, 'new-agnes');
    await userEvent.type(deepSeekInput, 'new-deepseek');
    await userEvent.click(screen.getByRole('button', { name: 'Save Settings' }));

    expect(onAgnesApiKeyChange).toHaveBeenCalledWith('new-agnes');
    await waitFor(() => expect(localStorage.getItem('deepseek_api_key')).toBe('new-deepseek'));
  });

  it('shows persistent queue defaults and an adjustable maximum wait', async () => {
    render(<ScriptStudioPanel agnesApiKey="agnes-key" onAgnesApiKeyChange={vi.fn()} domain="com" />);
    await userEvent.click(screen.getByRole('tab', { name: 'Direct Full-Script Paste' }));
    await userEvent.click(screen.getByRole('button', { name: 'Load Sample' }));
    await userEvent.click(screen.getByRole('button', { name: 'Validate & Preview Scenes' }));
    await userEvent.click(screen.getByText('Queue & Retry Settings'));

    const persistent = screen.getByRole('checkbox', { name: /Persistent Queue Mode/ });
    const maximumWait = screen.getByLabelText(/Maximum queue wait/);
    expect(persistent).toBeChecked();
    expect(maximumWait).toHaveValue(45);
    await userEvent.clear(maximumWait);
    await userEvent.type(maximumWait, '60');
    await userEvent.tab();
    expect(maximumWait).toHaveValue(60);
    await userEvent.click(persistent);
    expect(persistent).not.toBeChecked();
  });

  it('stops an active run cleanly and keeps recovery actions available', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException('Cancelled', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }));
    render(<ScriptStudioPanel agnesApiKey="agnes-key" onAgnesApiKeyChange={vi.fn()} domain="com" />);
    await userEvent.click(screen.getByRole('tab', { name: 'Direct Full-Script Paste' }));
    await userEvent.click(screen.getByRole('button', { name: 'Load Sample' }));
    await userEvent.click(screen.getByRole('button', { name: 'Validate & Preview Scenes' }));
    await userEvent.click(screen.getByRole('button', { name: 'Generate Complete Video' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Stop Run' }));

    expect(await screen.findByRole('button', { name: 'Resume from Scene 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry Scene 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Scene 1 Prompt & Retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Skip Scene 1 & Continue' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop Run' })).not.toBeInTheDocument();
    expect(screen.getByText(/Run stopped by user/)).toBeInTheDocument();
  });
});
