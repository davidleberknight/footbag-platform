/**
 * Page object for registration flow: /register, /register/check-email,
 * and the simulated-email-card (dev mode only).
 */
import type { Page } from '@playwright/test';

export class RegisterPage {
  constructor(private page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto('/register');
  }

  get givenNamesInput() {
    return this.page.getByLabel('Given name(s)');
  }

  get familyNameInput() {
    return this.page.getByLabel('Family name');
  }

  get emailInput() {
    return this.page.getByLabel('Email address');
  }

  get passwordInput() {
    return this.page.locator('#password');
  }

  get confirmPasswordInput() {
    return this.page.locator('#confirmPassword');
  }

  get bylawsCheckbox() {
    return this.page.locator('input[type=checkbox][name="bylaws_agreed"]');
  }

  get submitButton() {
    return this.page.getByRole('button', { name: /create account/i });
  }

  async fillRegistration(opts: {
    givenNames: string;
    familyName: string;
    email: string;
    password: string;
  }): Promise<void> {
    await this.givenNamesInput.fill(opts.givenNames);
    await this.familyNameInput.fill(opts.familyName);
    await this.emailInput.fill(opts.email);
    await this.passwordInput.fill(opts.password);
    await this.confirmPasswordInput.fill(opts.password);
    await this.bylawsCheckbox.check();
  }

  async submit(): Promise<void> {
    await this.submitButton.click();
  }

  /** On /register/check-email, extract the verify URL from the simulated email card. */
  async getSimulatedVerifyUrl(): Promise<string | null> {
    const card = this.page.locator('.sec-card-dev, .sec-card');
    if (await card.count() === 0) return null;
    const verifyLink = card.locator('a[href*="/verify?t="]');
    if (await verifyLink.count() === 0) return null;
    return verifyLink.first().getAttribute('href');
  }
}
