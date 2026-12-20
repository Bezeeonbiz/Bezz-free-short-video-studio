import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ScriptStudioPanel from '../studio-core/components/ScriptStudioPanel';

beforeEach(() => {
  localStorage.clear();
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
});
