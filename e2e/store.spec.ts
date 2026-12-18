import { expect, test, type Page } from '@playwright/test';

// each test makes its own account, so they don't depend on each other
const newEmail = () => `buyer-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

async function signUp(page: Page) {
  const email = newEmail();
  await page.goto('/register');
  await page.getByLabel('Name').fill('Ana Souza');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('e2e-password-123');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Confirm your email to place orders')).toBeVisible();
  return email;
}

// opens the confirmation email in the demo inbox and follows its link
async function confirmEmail(page: Page) {
  await page.goto('/inbox');
  await page.getByRole('button', { name: /Confirm your email/ }).click();
  const link = page.frameLocator('iframe').getByRole('link', { name: /confirm/i });
  const href = await link.getAttribute('href');
  expect(href).toContain('/verify-email?token=');
  await page.goto(href!);
  await expect(page.getByRole('heading', { name: 'Email confirmed' })).toBeVisible();
}

test('a visitor browses, filters and opens a product', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'All products', level: 1 })).toBeVisible();
  await expect(page.locator('.product-card')).toHaveCount(12);

  await page.getByRole('button', { name: 'Mugs', exact: true }).click();
  await expect(page).toHaveURL(/category=Mugs/);
  // waits for the filtered list (2 mugs in the sample data) before reading it,
  // otherwise it could still read the cards of the unfiltered list
  const cards = page.locator('.product-card');
  await expect(cards).toHaveCount(2);
  for (const text of await cards.allTextContents()) expect(text).toContain('Mugs');

  // click + toBeChecked instead of check(): the box follows the url, which updates a moment after the click
  const inStock = page.getByLabel('Only in stock');
  await inStock.click();
  await expect(inStock).toBeChecked();
  await expect(page).toHaveURL(/category=Mugs.*in_stock=1|in_stock=1.*category=Mugs/);
  await expect(cards).toHaveCount(2);

  await page.getByRole('link', { name: /Classic Coffee Mug/ }).click();
  await expect(page.getByRole('heading', { name: 'Classic Coffee Mug' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Mugs');
  await expect(page.getByRole('heading', { name: 'More in Mugs' })).toBeVisible();
});

test('a product page shows the ones looked at before it', async ({ page }) => {
  await page.goto('/products/desk-plant');
  await expect(page.getByRole('heading', { name: 'You looked at' })).toHaveCount(0);
  await page.goto('/products/dev-cap');
  const looked = page.locator('section', { has: page.getByRole('heading', { name: 'You looked at' }) });
  await expect(looked.getByRole('link', { name: /Desk Plant/i }).first()).toBeVisible();
  // the page itself isn't in its own list
  await page.goto('/products/desk-plant');
  await expect(looked.getByRole('link', { name: /Dev Cap/i }).first()).toBeVisible();
  await expect(looked.getByRole('link', { name: /Desk Plant/i })).toHaveCount(0);
});

test('filters the catalog by price', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Price' }).selectOption('over-50');
  await expect(page).toHaveURL(/price=over-50/);
  const cards = page.locator('.product-card');
  // hoodie, keyboard and headphones are the ones above $50 in the sample data
  await expect(cards).toHaveCount(3);
  await expect(page.getByRole('link', { name: /Mechanical Keyboard/ })).toBeVisible();

  await page.getByRole('combobox', { name: 'Price' }).selectOption('');
  await expect(cards).toHaveCount(12);
});

test('when the filters leave nothing, each one can be taken out on its own', async ({ page }) => {
  await page.goto('/?category=Mugs&price=over-50&in_stock=1');
  await expect(page.getByRole('heading', { name: 'Nothing with all these filters' })).toBeVisible();
  const on = page.getByRole('group', { name: 'Filters on' });
  await expect(on.getByRole('button')).toHaveCount(3);
  await on.getByRole('button', { name: 'Remove the filter Over $50' }).click();
  await expect(page).toHaveURL(/category=Mugs/);
  await expect(page).not.toHaveURL(/price=/);
  await expect(page.locator('.product-card')).toHaveCount(2);
});

test('a sold out product asks a visitor to log in before taking an email', async ({ page }) => {
  await page.goto('/products/large-mouse-pad');
  await page.getByRole('button', { name: "Email me when it's back" }).click();
  await expect(page).toHaveURL(/\/login\?next=/);
});

test('adding to the cart while logged out goes to the login', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add Desk Plant to the cart' }).click();
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
});

test("can't check out before confirming the email", async ({ page }) => {
  await signUp(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Add Desk Plant to the cart' }).click();
  await expect(page.getByText('Desk Plant added to the cart.')).toBeVisible();

  await page.goto('/cart');
  await expect(page.getByRole('button', { name: 'Checkout' })).toBeDisabled();

  // the "email me when it's back" doesn't need a confirmed email, only an account. It rides on
  // this test because sign ups are limited per IP, and the suite already uses most of them
  await page.goto('/products/large-mouse-pad');
  await page.getByRole('button', { name: "Email me when it's back" }).click();
  await expect(page.getByText("You'll get an email when it's back.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("You'll get an email when it's back.")).toBeVisible();
  await page.getByRole('button', { name: "Don't email me" }).click();
  await expect(page.getByRole('button', { name: "Email me when it's back" })).toBeVisible();
});

test('full purchase: sign up, confirm email, cart, pay and the order email', async ({ page }) => {
  await signUp(page);
  await confirmEmail(page);

  // two units of the mug from the card, one plant from the product page
  await page.goto('/');
  const addMug = page.getByRole('button', { name: 'Add Classic Coffee Mug to the cart' });
  await addMug.click();
  await expect(page.getByText('Classic Coffee Mug added to the cart.')).toBeVisible();
  await addMug.click();
  await expect(page.getByRole('link', { name: 'Cart, 2 items' })).toBeVisible();

  await page.goto('/products/desk-plant');
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await expect(page.getByRole('link', { name: 'Cart, 3 items' })).toBeVisible();

  await page.goto('/cart');
  await expect(page.locator('.cart-list li')).toHaveCount(2);
  // 2 x $14.90 + $21.90
  await expect(page.locator('.summary')).toContainText('$51.70');

  await page.getByRole('button', { name: 'Checkout' }).click();
  await expect(page.getByRole('heading', { name: 'Pay $51.70' })).toBeVisible();
  await page.getByRole('button', { name: /Pay \$51\.70/ }).click();

  await expect(page.getByText('Payment confirmed!')).toBeVisible();
  await expect(page.locator('.status')).toHaveText('Paid');
  await expect(page.locator('.steps li.done')).toHaveCount(2);
  // the cart is empty after paying
  await expect(page.getByRole('link', { name: 'Cart, 0 items' })).toBeVisible();

  // buy again puts the same three units back and opens the cart
  await page.getByRole('button', { name: 'Buy again' }).click();
  await expect(page.getByText('Added 3 items to the cart.')).toBeVisible();
  await expect(page).toHaveURL(/\/cart$/);
  await expect(page.getByRole('link', { name: 'Cart, 3 items' })).toBeVisible();

  await page.goto('/inbox');
  await expect(page.getByRole('button', { name: /confirmed/ })).toBeVisible();
});

test('the stock goes down after an order', async ({ page }, testInfo) => {
  // the server (and its stock) is shared by the desktop and phone runs, so this one runs once
  test.skip(testInfo.project.name !== 'desktop', 'changes the stock of the shared server');
  // Dev Cap starts with 3 in the sample data
  await page.goto('/products/dev-cap');
  await expect(page.getByText('Only 3 left')).toBeVisible();

  await signUp(page);
  await confirmEmail(page);
  await page.goto('/products/dev-cap');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await expect(page.getByRole('link', { name: 'Cart, 2 items' })).toBeVisible();
  await page.goto('/cart');
  await page.getByRole('button', { name: 'Checkout' }).click();
  await page.getByRole('button', { name: /Pay/ }).click();
  await expect(page.getByText('Payment confirmed!')).toBeVisible();

  await page.goto('/products/dev-cap');
  await expect(page.getByText('Only 1 left')).toBeVisible();
});
