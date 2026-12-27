/* global document, window -- inside the pages the browser opens */
/**
 * From a shared link to a paid place, in a real browser (spec §3.6 to §3.8 of the browser app;
 * SPK-REG-006, SPK-PAY-007, SPK-PAY-017, SPK-UX-001): a new parent signs in, says who they are,
 * adds a child, signs the waiver and reserves, all with the keyboard; then pays by card in every
 * way it can end: declined, abandoned, paid without an answer, and with the browser closed.
 *
 * Every screen of it is read by an accessibility checker (WCAG 2.0 to 2.2, A and AA) and laid out
 * at 320 points, which is what a 1280 point window enlarged to 400% leaves (WCAG 1.4.10).
 *
 * `cards` is the stand-in for the card service: what it captured is the money that moved.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const checker = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const RULES = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** Presses keys until the control has the focus, as a person without a mouse finds it. */
async function reach(page, control, expect) {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  const focused = () => control.evaluate((element) => element === document.activeElement);
  const passed = [];
  for (let presses = 0; presses < 60; presses += 1) {
    if (await focused()) return;
    await page.keyboard.press('Tab');
    passed.push(
      await page.evaluate(() => {
        const at = document.activeElement;
        return at?.getAttribute('aria-label') ?? at?.textContent?.trim().slice(0, 40) ?? '';
      }),
    );
  }
  throw new Error(`The Tab key never reached ${control}. It passed: ${passed.join(' | ')}`);
}

/**
 * @param {{ browser: import('@playwright/test').Browser, name: string, site: string,
 *   cards: { captured(): number[] }, step: Function, expect: Function,
 *   watch: (context: import('@playwright/test').BrowserContext) => void }} world
 */
export async function walkThePath({ browser, name, site, cards, step, expect, watch }) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    acceptDownloads: true,
    viewport: { width: 390, height: 844 },
  });
  watch(context);
  let page = await context.newPage();

  const button = (label) => page.getByRole('button', { name: label });
  const press = async (control, key = 'Enter') => {
    await reach(page, control, expect);
    await page.keyboard.press(key);
  };
  const write = async (field, text) => {
    await reach(page, field, expect);
    await page.keyboard.type(text);
  };
  /** Nothing the checker objects to, and nothing cut off or beside the page on a narrow one. */
  const readable = async (screen) => {
    await page.evaluate(checker);
    const found = () =>
      page.evaluate(
        async (runOnly) =>
          (await window.axe.run(document, { runOnly })).violations.map(
            ({ id, nodes }) => `${id}: ${nodes.map((node) => node.html.slice(0, 160)).join(' ')}`,
          ),
        RULES,
      );
    // Asked again until it is clean: a sheet that is still fading in has no full contrast yet.
    await expect.poll(found, `${screen}: what the accessibility checker found`).toEqual([]);
    await page.setViewportSize({ width: 320, height: 640 });
    const beside = () =>
      page.evaluate(() => {
        const wide = window.innerWidth;
        return [...document.querySelectorAll('button, input, h1, [role]')]
          .filter((element) => {
            const { width, left, right } = element.getBoundingClientRect();
            return width > 0 && (left < -1 || right > wide + 1);
          })
          .map((element) => element.getAttribute('aria-label') ?? element.textContent);
      });
    await expect.poll(beside, `${screen}: what a narrow window cuts off`).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
  };

  const listed = await context.request.get(`${site}/v1/offerings?organization=dev&limit=50`);
  const classes = (await listed.json()).items;
  const linkTo = (title) => {
    const found = classes.find((item) => item.name === title);
    if (!found) throw new Error(`The demo has no class called ${title}.`);
    return `${site}/registration/offering/${found.id}`;
  };
  const captured = () => cards.captured().length;
  const cardPage = () => page.getByRole('heading', { name: 'Test card page' });

  await step('§3.6: with the keyboard alone, from the link to an account', async () => {
    await page.goto(linkTo('Mini kickers (ages 5 to 8)'));
    await expect(button('Sign in to register')).toBeVisible();
    await readable('the class');
    await press(button('Sign in to register'));
    await expect(button('Continue to sign-in')).toBeVisible();
    await readable('signing in');
    await press(button('Continue to sign-in'));
    await write(page.getByLabel('Email'), `path-${name}@example.test`);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('tab', { name: "I'm new here" })).toBeVisible();
    await readable('no account yet');
    await press(page.getByRole('tab', { name: "I'm new here" }), 'Space');
    await write(page.getByRole('textbox', { name: 'First name' }), 'Alex');
    await write(page.getByRole('textbox', { name: 'Last name' }), 'Morgan');
    await typeDate(page.getByLabel('Date of birth'), '1990-04-02');
    await readable('a new account');
    await press(button('Create my record'));
    await press(button('Continue where you were'));
    await expect(button(/^Register/)).toBeVisible();
  });

  /** A date field's parts are the browser's own: which keys fill them differs, its value not. */
  async function typeDate(field, date) {
    await reach(page, field, expect);
    const [year, month, day] = date.split('-');
    await page.keyboard.type(`${month}${day}${year}`);
    if ((await field.inputValue()) !== date) await field.fill(date);
    await expect(field).toHaveValue(date);
  }

  await step('§3.6: with the keyboard alone, the child, the waiver and the place', async () => {
    await press(button(/^Register/));
    await expect(button(/Add your child/)).toBeVisible();
    await readable("who's playing");
    await press(button(/Add your child/));
    await write(page.getByRole('textbox', { name: /^First/ }), 'Mia');
    await typeDate(page.getByLabel('Birth date'), `${new Date().getUTCFullYear() - 6}-02-14`);
    await press(page.getByRole('checkbox', { name: /parent or guardian/ }), 'Space');
    await readable('a child');
    await press(button('Add Mia'));
    await press(button('Not now'));
    // Added from here, so already chosen.
    await expect(page.getByRole('checkbox', { name: /^Mia/ })).toBeChecked();
    await press(button(/^Continue/));
    await expect(button(/^Sign /)).toBeVisible();
    await readable('the review');
    await press(button(/^Sign /));
    await press(page.getByRole('checkbox', { name: /I have read/ }), 'Space');
    await readable('the waiver');
    await press(button(/^Accept/));
    await expect(page.getByText('Accepted on').first()).toBeVisible();
    await press(page.getByRole('dialog').getByRole('button', { name: 'Close' }));
    const before = captured();
    await press(button('Reserve and pay at the desk'));
    await expect(page.getByText(/reserved/i).first()).toBeVisible();
    await readable('reserved');
    expect(captured()).toBe(before);
  });

  /** The same parent and child, to the review of another class. */
  const review = async (title) => {
    await page.goto(linkTo(title));
    await button(/^Register/).click();
    const mia = page.getByRole('checkbox', { name: /^Mia/ });
    await expect(mia).toBeVisible();
    if (!(await mia.isChecked())) await mia.click();
    await button(/^Continue/).click();
    await expect(button(/^Pay \$/)).toBeVisible();
  };
  const signItsForm = async () => {
    await button(/^Sign /).click();
    await button(/^Read and sign/).click();
    const form = page.getByRole('dialog').last();
    await form.getByRole('checkbox').click();
    await readable('an activity form');
    await form.getByRole('button', { name: /^Sign/ }).click();
    await expect(page.getByText('All required forms are signed')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  };
  const pay = async () => {
    await button(/^Pay \$/).click();
    await expect(cardPage()).toBeVisible();
  };

  await step('SPK-PAY-017: a declined and an abandoned card cost nothing', async () => {
    const before = captured();
    await review('Junior Skills');
    await signItsForm();
    await pay();
    await button('Pay with a card that is declined').click();
    await expect(page.getByRole('alert')).toHaveText('Your card was declined.');
    await button('Go back').click();
    await expect(button('Open the payment page')).toBeVisible();
    await readable('back without paying');
    expect(captured()).toBe(before);
  });

  await step('SPK-PAY-007: a payment without an answer is said so, and taken once', async () => {
    const before = captured();
    await button('Open the payment page').click();
    await expect(cardPage()).toBeVisible();
    // The card service is out of reach at the moment the parent comes back.
    cards.next('drop', 'drop', 'drop', 'drop');
    await button('Pay with a card that works').click();
    await expect(page.getByText('No answer yet').first()).toBeVisible();
    await expect(button(/^Pay/)).toHaveCount(0);
    await expect(button('Open the payment page')).toHaveCount(0);
    await readable('no answer yet');
    // It answers again, some presses later: the app asked it more or less often until then.
    await expect(async () => {
      const again = button(/^Check again/).first();
      if (await again.isVisible()) await again.click();
      await expect(page.getByRole('heading', { name: 'Mia is in.' })).toBeVisible({
        timeout: 4_000,
      });
    }).toPass({ timeout: 30_000 });
    await readable('confirmed');
    expect(captured()).toBe(before + 1);
  });

  await step('the place goes into the phone’s calendar as a file', async () => {
    await button(/^Add to phone/).click();
    await expect(button('Download calendar file')).toBeVisible();
    await readable('the calendar');
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      button('Download calendar file').click(),
    ]);
    expect(file.suggestedFilename()).toMatch(/\.ics$/);
    const text = readFileSync(await file.path(), 'utf8');
    expect(text).toContain('BEGIN:VEVENT');
    expect(text).toContain('Junior Skills');
  });

  await step('§3.7: paid, and the browser closed: no second charge is offered', async () => {
    const before = captured();
    // Its waiver is the one signed for the first class: not asked for again (SPK-REG-011).
    await review('Junior Skills 2');
    await pay();
    await page.route('**/payment-return**', (route) => route.abort());
    await button('Pay with a card that works').click();
    await expect.poll(captured).toBe(before + 1);
    await page.close();
    page = await context.newPage();
    await page.goto(site);
    await expect(button(/^Check, /)).toBeVisible();
    await expect(button(/^Pay \$/)).toHaveCount(0);
    await button(/^Check, /).click();
    await expect(page.getByText('Payment received')).toBeVisible({ timeout: 40_000 });
    await expect(button(/^Pay/)).toHaveCount(0);
    expect(captured()).toBe(before + 1);
  });

  await context.close();
}
