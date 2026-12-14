import { expect, test } from './_fixtures';

test('Quick Launch keeps the prompt when the submit is rejected for an expired login', async ({ page, env, baseURL }, testInfo) => {
  test.skip(testInfo.project.use.isMobile === true, 'Quick Launch is in the desktop sessions pane.');

  // Log in once without an init script, so the token the 401 removes stays
  // removed (as it does for a real operator) until the login form is used.
  const login = await page.request.post(`${baseURL}/api/v1/auth/login`, {
    data: { username: env.adminUser, password: env.adminPass },
  });
  const { token } = await login.json();
  await page.goto('/admin/');
  await page.evaluate((t) => localStorage.setItem('pw-admin-token', t), token);
  await page.goto(`/admin/#/app/${env.appId}/feedback`);
  await page.reload();

  const draftKey = `pw-unified-composer-draft:qdp-${env.appId}`;
  const readDraft = () => page.evaluate((key) => {
    const stored = localStorage.getItem(key);
    return stored ? JSON.parse(stored).text : null;
  }, draftKey);
  const prompt = page.getByPlaceholder('What should we cook up?');
  const text = 'Prompt written just before the login expired.';

  await page.getByTitle('New session', { exact: true }).click();
  await prompt.fill(text);

  // The session expired server-side: ticket creation is refused.
  await page.route('**/api/v1/admin/feedback', (route) => (
    route.request().method() === 'POST'
      ? route.fulfill({ status: 401, json: { error: 'Unauthorized' } })
      : route.fallback()
  ));
  await page.locator('.qdp-panel').getByRole('button', { name: 'Send', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Admin Login' })).toBeVisible();
  await expect.poll(readDraft).toBe(text);
  await page.unroute('**/api/v1/admin/feedback');

  await page.locator('.login-card input[type="text"]').fill(env.adminUser);
  await page.locator('.login-card input[type="password"]').fill(env.adminPass);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  // Back where the operator was, with the unsent prompt waiting in the
  // composer rather than buried under whichever app happens to be selected.
  await expect(prompt).toBeVisible();
  await expect(prompt).toHaveValue(text);
  await expect(page.locator('.qdp-title-app')).toHaveText('Propanes Admin (E2E)');
  await expect.poll(readDraft).toBe(text);
});
