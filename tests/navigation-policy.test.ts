import { isAllowedRendererNavigation } from '../src/main/navigation-policy';

describe('renderer navigation policy', () => {
  it('allows only the configured local development origin', () => {
    const entry = 'http://localhost:3000/main_window';
    expect(isAllowedRendererNavigation('http://localhost:3000/settings', entry)).toBe(true);
    expect(isAllowedRendererNavigation('https://localhost:3000/settings', entry)).toBe(false);
    expect(isAllowedRendererNavigation('https://example.com', entry)).toBe(false);
  });

  it('allows only the configured packaged entry file and rejects remote or sibling files', () => {
    const entry = 'file:///D:/apps/fe-deployer/index.html';
    expect(isAllowedRendererNavigation('file:///D:/apps/fe-deployer/index.html', entry)).toBe(true);
    expect(isAllowedRendererNavigation('file:///D:/apps/fe-deployer/index.html?route=settings', entry)).toBe(true);
    expect(isAllowedRendererNavigation('file:///D:/apps/fe-deployer/other.html', entry)).toBe(false);
    expect(isAllowedRendererNavigation('file:///D:/secret.html', entry)).toBe(false);
    expect(isAllowedRendererNavigation('https://example.com', entry)).toBe(false);
  });
});
