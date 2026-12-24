import { TaskbarUpdateIndicator, UPDATE_OVERLAY_ICON_DATA_URL } from '../src/main/services/taskbar-update-indicator';

function mockWindow(focused: boolean): {
  isFocused: () => boolean;
  setOverlayIcon: ReturnType<typeof vi.fn<(overlay: unknown, description: string) => void>>;
  flashFrame: ReturnType<typeof vi.fn<(flag: boolean) => void>>;
} {
  return {
    isFocused: () => focused,
    setOverlayIcon: vi.fn<(overlay: unknown, description: string) => void>(),
    flashFrame: vi.fn<(flag: boolean) => void>(),
  };
}

describe('TaskbarUpdateIndicator', () => {
  it('uses a non-empty embedded PNG data URL for the red update overlay icon', () => {
    expect(UPDATE_OVERLAY_ICON_DATA_URL.startsWith('data:image/png;base64,')).toBe(true);
    expect(UPDATE_OVERLAY_ICON_DATA_URL.length).toBeGreaterThan(80);
  });

  it('shows a red overlay icon on Windows and flashes only unfocused windows', () => {
    const focused = mockWindow(true);
    const background = mockWindow(false);
    const overlay = { id: 'red-badge' };
    const createOverlayIcon = vi.fn(() => overlay);
    const indicator = new TaskbarUpdateIndicator({
      getWindows: () => [focused, background],
      createOverlayIcon,
      platform: 'win32',
    });

    indicator.show({ flash: true });

    expect(createOverlayIcon).toHaveBeenCalledTimes(1);
    expect(focused.setOverlayIcon).toHaveBeenCalledWith(overlay, '发现远端分支更新，等待发布确认');
    expect(background.setOverlayIcon).toHaveBeenCalledWith(overlay, '发现远端分支更新，等待发布确认');
    expect(focused.flashFrame).not.toHaveBeenCalled();
    expect(background.flashFrame).toHaveBeenCalledWith(true);

    // 后续刷新复用已创建的图标实例，不重复创建。
    indicator.show();
    expect(createOverlayIcon).toHaveBeenCalledTimes(1);
    expect(background.flashFrame).toHaveBeenCalledTimes(1);
  });

  it('stops flashing on focus while keeping the red overlay until cleared', () => {
    const window = mockWindow(false);
    const overlay = { id: 'red-badge' };
    const indicator = new TaskbarUpdateIndicator({
      getWindows: () => [window],
      createOverlayIcon: () => overlay,
      platform: 'win32',
    });

    indicator.show({ flash: true });
    expect(window.flashFrame).toHaveBeenLastCalledWith(true);
    indicator.handleWindowFocus();
    expect(window.flashFrame).toHaveBeenLastCalledWith(false);
    expect(window.setOverlayIcon).toHaveBeenLastCalledWith(overlay, '发现远端分支更新，等待发布确认');

    indicator.clear();
    expect(window.setOverlayIcon).toHaveBeenLastCalledWith(null, '');
    expect(window.flashFrame).toHaveBeenLastCalledWith(false);
  });

  it('skips the Windows overlay API on other platforms but still supports flashing', () => {
    const window = mockWindow(false);
    const createOverlayIcon = vi.fn(() => ({ id: 'red-badge' }));
    const indicator = new TaskbarUpdateIndicator({
      getWindows: () => [window],
      createOverlayIcon,
      platform: 'linux',
    });

    indicator.show({ flash: true });
    expect(createOverlayIcon).not.toHaveBeenCalled();
    expect(window.setOverlayIcon).not.toHaveBeenCalled();
    expect(window.flashFrame).toHaveBeenCalledWith(true);

    indicator.clear();
    expect(window.setOverlayIcon).not.toHaveBeenCalled();
    expect(window.flashFrame).toHaveBeenLastCalledWith(false);
  });

  it('never throws when icon creation or window calls fail', () => {
    const broken = {
      isFocused: () => false,
      setOverlayIcon: vi.fn<(overlay: unknown, description: string) => void>().mockImplementation(() => { throw new Error('overlay failed'); }),
      flashFrame: vi.fn<(flag: boolean) => void>().mockImplementation(() => { throw new Error('flash failed'); }),
    };
    const indicator = new TaskbarUpdateIndicator({
      getWindows: () => [broken],
      createOverlayIcon: () => { throw new Error('icon failed'); },
      platform: 'win32',
    });

    expect(() => indicator.show({ flash: true })).not.toThrow();
    expect(broken.setOverlayIcon).not.toHaveBeenCalled();
    expect(() => indicator.clear()).not.toThrow();
  });
});
