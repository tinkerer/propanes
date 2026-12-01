import { test, expect } from './_fixtures';

test('structured message survives an offline reload and clears on delivery', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', { get: () => sessionStorage.getItem('test-offline') !== 'true' });
  });
  const sent: string[] = [];
  await page.route('**/agent-sessions/session-message/send-keys', async (route) => {
    sent.push(route.request().postDataJSON().keys);
    await route.fulfill({ json: { ok: sent.length > 1, error: 'Session temporarily unavailable' } });
  });
  await page.goto('/admin/?isolate=msg-fixture&fixture=session-message');
  const input = page.getByPlaceholder('Send prompt to session...');
  const send = page.getByRole('button', { name: 'Send', exact: true });
  const draft = 'Keep this entire structured session prompt for retry.';
  await input.fill(draft);
  await page.evaluate(() => sessionStorage.setItem('test-offline', 'true'));
  await send.click();
  await expect(page.getByText('Message queued until you reconnect.')).toBeVisible();
  await expect(input).toHaveValue(draft);
  expect(sent).toEqual([]);

  await page.reload();
  await expect(input).toHaveValue(draft);
  await send.click();
  await page.evaluate(() => {
    sessionStorage.removeItem('test-offline');
    window.dispatchEvent(new Event('online'));
  });
  await expect(page.getByText(/Queued message failed to send/)).toBeVisible();
  await expect(input).toHaveValue(draft);
  expect(sent).toEqual([draft]);
  await page.evaluate(() => sessionStorage.setItem('test-offline', 'true'));
  await send.click();
  await expect(page.getByText('Message queued until you reconnect.')).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.removeItem('test-offline');
    window.dispatchEvent(new Event('online'));
  });
  await expect(input).toHaveValue('');
  expect(sent).toEqual([draft, draft]);
  await page.reload();
  await expect(input).toHaveValue('');
});

test('structured answer survives reload and a rejected send', async ({ page }) => {
  let acknowledge = false;
  await page.route('**/agent-sessions/session-answer/send-keys', (route) =>
    route.fulfill({ json: { ok: acknowledge, error: 'Answer was rejected' } }),
  );
  await page.goto('/admin/?isolate=msg-fixture&fixture=session-answer');
  const answer = page.getByPlaceholder(/^Type your answer/);
  const submit = page.getByRole('button', { name: 'Send answer' });
  await answer.fill('Keep the full answer.');
  await page.reload();
  await expect(answer).toHaveValue('Keep the full answer.');
  await submit.click();
  await expect(page.getByText('Answer was rejected')).toBeVisible();
  await expect(answer).toHaveValue('Keep the full answer.');
  acknowledge = true;
  await submit.click();
  await expect(answer).toBeHidden();
  await page.reload();
  await expect(answer).toHaveValue('');
});

test('inline answers resume at the first unacknowledged question after reload', async ({ page }) => {
  const sent: string[] = [];
  let rejectSecond = true;
  await page.route('**/agent-sessions/inline-text-answers/send-keys', (route) => {
    const { keys } = route.request().postDataJSON();
    sent.push(keys);
    return route.fulfill({ json: { ok: !(keys === 'Second answer' && rejectSecond), error: 'Answer was rejected' } });
  });
  await page.goto('/admin/?isolate=msg-fixture&fixture=inline-text-answers');
  const answers = page.getByPlaceholder(/^Type your answer/);
  await expect(answers.nth(0)).toBeFocused();
  await answers.nth(0).fill('First answer');
  await answers.nth(1).fill('Second answer');
  const submit = page.locator('.sm-iprompt-submit');
  await submit.click();
  await expect(page.getByText('Answer was rejected')).toBeVisible();
  await page.reload();
  await expect(answers.nth(0)).toBeDisabled();
  await expect(answers.nth(0)).toHaveValue('');
  await expect(answers.nth(1)).toHaveValue('Second answer');
  rejectSecond = false;
  await submit.click();
  await expect(answers.nth(1)).toHaveValue('');
  expect(sent).toEqual(['First answer', 'Second answer', 'Second answer']);
});
