// Run against the local build, with the same PUBLIC_TURNSTILE_SITE_KEY used to build it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const site = "https://website.test";
const key = process.env.PUBLIC_TURNSTILE_SITE_KEY || "";
const token = "signup-token";
const dist = new URL("../dist/", import.meta.url);

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  let submission;
  await page.route("**/*", async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== site) return route.abort();
    if (pathname === "/waitlist") {
      submission = route.request().postDataJSON();
      const ok = key
        ? submission.turnstile === token
        : submission.turnstile === undefined;
      return route.fulfill({ status: ok ? 200 : 403, json: { ok } });
    }
    if (pathname === "/turnstile.js") {
      return route.fulfill({
        contentType: "text/javascript",
        body: `
        for (const widget of document.querySelectorAll('.cf-turnstile')) {
          const field = document.createElement('input');
          field.type = 'hidden';
          field.name = 'cf-turnstile-response';
          field.value = ${JSON.stringify(token)};
          widget.append(field);
        }
      `,
      });
    }
    if (pathname === "/build/" || pathname.endsWith(".js")) {
      const file =
        pathname === "/build/" ? "build/index.html" : pathname.slice(1);
      const body = (await readFile(new URL(file, dist), "utf8"))
        .replaceAll("https://relay.molty.uno/waitlist", site + "/waitlist")
        .replaceAll(
          "https://challenges.cloudflare.com/turnstile/v0/api.js",
          site + "/turnstile.js",
        );
      return route.fulfill({
        contentType: file.endsWith(".js") ? "text/javascript" : "text/html",
        body,
      });
    }
    try {
      return await route.fulfill({
        path: fileURLToPath(new URL(pathname.slice(1), dist)),
      });
    } catch {
      return route.abort();
    }
  });
  await page.goto(site + "/build/");
  const form = page.locator("form[data-live]");
  await form.waitFor();
  const widget = form.locator(".cf-turnstile");
  assert.equal(await widget.count(), key ? 1 : 0);
  if (key) {
    assert.equal(await widget.getAttribute("data-sitekey"), key);
    await widget
      .locator('input[name="cf-turnstile-response"]')
      .waitFor({ state: "attached" });
  }
  await form.locator('input[name="email"]').fill("signup@example.org");
  const sent = page.waitForResponse(site + "/waitlist");
  await form.locator('button[type="submit"]').click();
  assert.equal((await sent).status(), 200);
  assert.equal(submission?.email, "signup@example.org");
  await form.locator('input[name="email"]').waitFor({ state: "detached" });
  console.log(
    `Rendered waitlist accepted a signup ${key ? "with" : "without"} Turnstile.`,
  );
} finally {
  await browser.close();
}
