import { expect, test } from './_fixtures';

test('Propanes Setup lists setup sessions and starts a new app', async ({ loggedInPage: page, env }, testInfo) => {
  test.skip(testInfo.project.use.isMobile === true, 'The app sidebar is desktop only.');

  // Starting a real setup assistant needs an agent CLI, so add the row the
  // server would return for one to the (otherwise real) session list. Its
  // agent belongs to the seeded app, which is where it used to be listed.
  const now = new Date().toISOString();
  const session = {
    id: 'E2ESETUPSESSION', appId: env.appId, isSetup: true, status: 'completed', runtime: 'claude',
    permissionProfile: 'interactive-require', title: 'Onboard a storefront', createdAt: now, startedAt: now, completedAt: now,
  };
  await page.route('**/api/v1/admin/agent-sessions?*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: [session, ...(await response.json())] });
  });
  await page.route('**/api/v1/admin/agent-sessions', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: [session, ...(await response.json())] });
  });
  // Keep pushed session lists from replacing the one above.
  await page.routeWebSocket(/\/ws\/admin/, () => {});

  await page.goto(`/admin/#/app/${env.appId}/sessions`);
  await page.reload();
  const nav = page.getByRole('navigation', { name: 'Workspace navigation' });
  const card = page.locator('.session-card', { hasText: 'Onboard a storefront' });
  await expect(nav.getByRole('link', { name: 'Propanes Admin (E2E)' })).toBeVisible();
  await expect(card).toHaveCount(0);

  await nav.getByRole('link', { name: 'Propanes Setup' }).click();
  await expect(page).toHaveURL(/#\/app\/__setup__\/sessions$/);
  await expect(card).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Sessions', exact: true })).toHaveClass(/active/);

  await nav.getByRole('button', { name: 'New app', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Start with something small' })).toBeVisible();
});
