import { expect, test } from './_fixtures';

test('Quick Launch retains a rejected prompt until ProPanes creates its ticket', async ({ loggedInPage: page, env }, testInfo) => {
  test.skip(testInfo.project.use.isMobile === true, 'Quick Launch is in the desktop sessions pane.');

  const draftKey = `pw-unified-composer-draft:qdp-${env.appId}`;
  const readDraft = () => page.evaluate((key) => {
    const stored = localStorage.getItem(key);
    return stored ? JSON.parse(stored).text : null;
  }, draftKey);
  const openQuickLaunch = () => page.getByTitle('New session', { exact: true }).click();
  const prompt = page.getByPlaceholder('What should we cook up?');
  const send = page.locator('.qdp-panel').getByRole('button', { name: 'Send', exact: true });
  const oversized = 'Quick Launch draft. '.repeat(5001).trim();

  await openQuickLaunch();
  await prompt.fill(oversized);
  await prompt.press('Escape');
  await expect(prompt).toBeHidden();
  await expect.poll(readDraft).toBe(oversized);

  await openQuickLaunch();
  await expect(prompt).toHaveValue(oversized);
  await send.click();
  await expect(page.getByText('Validation failed', { exact: true })).toBeVisible();
  await expect(prompt).toHaveValue(oversized);
  await expect.poll(readDraft).toBe(oversized);

  await page.reload();
  await openQuickLaunch();
  await expect(prompt).toHaveValue(oversized);
  const accepted = 'Retried Quick Launch prompt\n\n' + 'Keep the full description. '.repeat(100);
  await prompt.fill(accepted);
  // Keep ticket creation real while preventing the test from starting an agent.
  await page.route('**/api/v1/admin/dispatch', (route) => route.fulfill({
    status: 503,
    json: { error: 'Launch target unavailable' },
  }));
  const ticketCreated = page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/admin/feedback') &&
    response.request().method() === 'POST' &&
    response.status() === 201,
  );
  await send.click();
  const { id } = await (await ticketCreated).json();

  const ticketLink = page.getByRole('link', { name: 'Open saved ticket' });
  await expect(ticketLink).toHaveAttribute('href', `#/tickets/${id}`);
  await expect(prompt).toHaveValue('');
  await expect.poll(readDraft).toBeNull();
  const token = await page.evaluate(() => localStorage.getItem('pw-admin-token'));
  const ticket = await page.request.get(`/api/v1/admin/feedback/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(ticket.ok()).toBe(true);
  expect((await ticket.json()).description).toBe(accepted.trim());
});
