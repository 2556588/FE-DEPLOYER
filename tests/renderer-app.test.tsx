// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BranchPicker } from '../src/renderer/App';
import type { GitRef } from '../src/shared/config-types';

const refs: GitRef[] = [
  { type: 'localBranch', name: 'refs/heads/main', displayName: 'main', commit: 'a'.repeat(40) },
  { type: 'remoteBranch', name: 'refs/remotes/origin/release', displayName: 'release', commit: 'b'.repeat(40) },
];

describe('BranchPicker', () => {
  it('keeps draft input separate and restores the committed value on escape/outside click', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<BranchPicker value="main" refs={refs} currentBranch="main" onChange={onChange} onRefresh={vi.fn()} />);
    const input = screen.getByLabelText('目标分支');

    await user.click(input);
    await user.clear(input);
    await user.type(input, 'invalid');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('main');

    await user.click(input);
    await user.clear(input);
    await user.type(input, 'invalid');
    fireEvent.mouseDown(document.body);
    expect(input).toHaveValue('main');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('commits an exact listed branch or the first filtered result on enter', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<BranchPicker value="main" refs={refs} currentBranch="main" onChange={onChange} onRefresh={vi.fn()} />);
    const input = screen.getByLabelText('目标分支');
    await user.click(input);
    await user.clear(input);
    await user.type(input, 'rel');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('release');
  });
});
