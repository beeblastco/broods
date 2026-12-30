import { expect, test } from "@playwright/test";

const GALLERY_URL = "/ui-gallery?tab=credential-copy";

test("copies a masked credential only after an active click succeeds", async ({
  page,
}) => {
  await page.addInitScript((): void => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string): Promise<void> => {
          document.documentElement.dataset.clipboardValue = value;
        },
      },
    });
  });
  await page.goto(GALLERY_URL);
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  await expect(page.getByText("clipboard fixture")).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-clipboard-value",
  );
  await page
    .getByRole("button", { name: "Copy runtime key", exact: true })
    .first()
    .click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-clipboard-value",
    "clipboard fixture",
  );
  await expect(
    page
      .getByRole("button", { name: "Copy runtime key", exact: true })
      .locator("svg.lucide-check"),
  ).toBeVisible();
});

test("does not report a denied clipboard write as successful", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error): void => {
    errors.push(error.message);
  });
  await page.addInitScript((): void => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (): Promise<void> => {
          throw new DOMException("Denied", "NotAllowedError");
        },
      },
    });
  });
  await page.goto(GALLERY_URL);
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  await page
    .getByRole("button", { name: "Copy runtime key", exact: true })
    .first()
    .click();
  await expect(
    page
      .getByRole("button", { name: "Copy runtime key", exact: true })
      .locator("svg.lucide-check"),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("refuses credential copying without transient user activation", async ({
  page,
}) => {
  await page.addInitScript((): void => {
    Object.defineProperty(navigator, "userActivation", {
      value: { isActive: false },
    });
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (): Promise<void> => {
          document.documentElement.dataset.clipboardValue = "unexpected";
        },
      },
    });
  });
  await page.goto(GALLERY_URL);
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  await page
    .getByRole("button", { name: "Copy runtime key", exact: true })
    .first()
    .click();
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-clipboard-value",
  );
  await expect(
    page
      .getByRole("button", { name: "Copy runtime key", exact: true })
      .locator("svg.lucide-check"),
  ).toHaveCount(0);
});

test("supports trusted clicks when the activation API is unavailable", async ({
  page,
}) => {
  await page.addInitScript((): void => {
    Object.defineProperty(navigator, "userActivation", { value: undefined });
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string): Promise<void> => {
          document.documentElement.dataset.clipboardValue = value;
        },
      },
    });
  });
  await page.goto(GALLERY_URL);
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  await page
    .getByRole("button", { name: "Copy runtime key", exact: true })
    .first()
    .click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-clipboard-value",
    "clipboard fixture",
  );
});

test("ignores a failed earlier write after a newer copy succeeds", async ({
  page,
}) => {
  await page.addInitScript((): void => {
    let writes = 0;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (): Promise<void> => {
          writes += 1;
          if (writes === 1) {
            return new Promise((_resolve, reject): void => {
              document.addEventListener(
                "reject-old-copy",
                (): void =>
                  reject(new DOMException("Denied", "NotAllowedError")),
                { once: true },
              );
            });
          }
          return Promise.resolve();
        },
      },
    });
  });
  await page.goto(GALLERY_URL);
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  const button = page
    .getByRole("button", { name: "Copy runtime key", exact: true })
    .first();
  await button.click();
  await button.click();
  await expect(
    page
      .getByRole("button", { name: "Copy runtime key", exact: true })
      .locator("svg.lucide-check"),
  ).toBeVisible();
  await page.evaluate((): void => {
    document.dispatchEvent(new Event("reject-old-copy"));
  });
  await expect(
    page
      .getByRole("button", { name: "Copy runtime key", exact: true })
      .locator("svg.lucide-check"),
  ).toBeVisible();
});

test("revealing the key moves no cell", async ({ page }) => {
  await page.goto(GALLERY_URL);
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  const boxes = (): Promise<string[]> =>
    page
      .locator("td, th")
      .evaluateAll((all) =>
        all.map((cell) => JSON.stringify(cell.getBoundingClientRect())),
      );
  const before = await boxes();

  await page
    .getByRole("button", { name: "Reveal runtime key", exact: true })
    .first()
    .click();
  await expect(page.getByText("clipboard fixture").first()).toBeVisible();

  expect(await boxes()).toEqual(before);
});
