import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syntheticPdf } from "../helpers";

test.skip(
  !process.env.E2E_INVOICE_TOKEN,
  "Run npm run test:e2e to provision an isolated invoice key.",
);

test("assisted invoices handle retries and attach the original while preserving payments", async ({
  request,
  page,
}, info) => {
  const token = process.env.E2E_INVOICE_TOKEN;
  const year = info.project.name === "mobile" ? "2098" : "2097";
  const headers = { Authorization: "Bearer " + token };
  const invoice = {
    source: "pdf",
    provider: "Servicio de prueba " + info.project.name,
    category: "Gas",
    dueDate: year + "-07-15",
    amount: "123.45",
    reference: "SYNTHETIC-1",
    installment: "1",
  };
  const file = {
    name: "synthetic-invoice.pdf",
    mimeType: "application/pdf",
    buffer: syntheticPdf([
      "First installment",
      "Second installment",
      info.project.name,
    ]),
  };
  const submit = (multipart: Record<string, string | typeof file>) =>
    request.post("/api/invoices", { headers, multipart });
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(
    (await request.post("/api/invoices", { multipart: invoice })).status(),
  ).toBe(401);
  expect((await request.get("/api/export", { headers })).status()).toBe(401);
  expect((await submit(invoice)).status()).toBe(400);
  expect(
    (await submit({ ...invoice, dueDate: year + "-02-30", file })).status(),
  ).toBe(400);
  expect(
    (
      await submit({
        ...invoice,
        file: { ...file, buffer: Buffer.from("%PDF-invalid") },
      })
    ).status(),
  ).toBe(400);

  const concurrent = await Promise.all([
    submit({ ...invoice, file }),
    submit({ ...invoice, file }),
  ]);
  expect(concurrent.map((response) => response.status()).sort()).toEqual([
    200, 201,
  ]);
  const results = await Promise.all(
    concurrent.map((response) => response.json()),
  );
  const expensePath = results[0].expensePath;
  expect(results[1].expensePath).toEqual(expensePath);
  expect((await submit({ ...invoice, amount: "1.00", file })).status()).toBe(
    409,
  );
  expect(
    (await submit({ ...invoice, dueDate: year + "-08-15", file })).status(),
  ).toBe(409);
  expect(
    (
      await submit({
        ...invoice,
        file: {
          ...file,
          buffer: syntheticPdf(["Conflicting copy"]),
        },
      })
    ).status(),
  ).toBe(409);

  const second = await submit({
    ...invoice,
    installment: "2",
    dueDate: year + "-08-15",
    file,
  });
  expect(second.status()).toBe(201);
  expect((await second.json()).expensePath).not.toEqual(expensePath);

  const email = {
    ...invoice,
    provider: "Agua de prueba " + info.project.name,
    category: "Agua",
    source: "gmail",
    reference: "gmail:synthetic-message",
  };
  const emailResult = await submit(email);
  expect(emailResult.status()).toBe(201);
  const emailExpense = await emailResult.json();
  expect(emailExpense.hasPdf).toBe(false);
  await page.goto("/login");
  await page
    .getByLabel("Contraseña")
    .fill(process.env.HOUSE_OPS_ADMIN_PASSWORD!);
  await page.getByRole("button", { name: "Entrar a casa" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto(emailExpense.expensePath);
  const note = page.locator('form.expense-form textarea[name="notes"]');
  await expect(note).toHaveValue(/Comprobante pendiente/);
  await expect(page.getByText("Todavía no registramos pagos.")).toBeVisible();
  await page.getByLabel("Importe pagado ($)", { exact: true }).fill("1.25");
  await page
    .getByRole("button", { name: "Registrar pago", exact: true })
    .click();
  await expect(page).toHaveURL(/saved=1/);

  const emailFile = {
    ...file,
    buffer: syntheticPdf(["Water bill", info.project.name]),
  };
  const attachment = await submit({
    ...email,
    reference: "WATER-1",
    source: "pdf",
    file: emailFile,
  });
  expect(attachment.status()).toBe(200);
  expect(await attachment.json()).toMatchObject({
    status: "attached",
    expensePath: emailExpense.expensePath,
    hasPdf: true,
  });
  await page.goto(emailExpense.expensePath);
  await expect(note).toHaveValue("");
  await expect(page.locator(".payment-item")).toHaveCount(1);
  await expect(page.locator(".payment-item")).toContainText("1,25");
  const pdfPath = await page
    .getByRole("link", { name: /Abrir comprobante/ })
    .getAttribute("href");
  expect(pdfPath).toBeTruthy();
  expect((await request.get(pdfPath!, { headers })).status()).toBe(401);
  expect(
    (await (await page.request.get(pdfPath!)).body()).equals(emailFile.buffer),
  ).toBe(true);

  await page.goto("/audit");
  const events = page
    .locator(".audit-row")
    .filter({ hasText: "Registro " + expensePath.split("/").at(-1) });
  await expect(
    events.filter({ hasText: "Codex · Facturas cargó un gasto" }),
  ).toHaveCount(1);
  const emailEvents = page.locator(".audit-row").filter({
    hasText: "Registro " + emailExpense.expensePath.split("/").at(-1),
  });
  await expect(
    emailEvents.filter({ hasText: "Codex · Facturas corrigió un gasto" }),
  ).toHaveCount(1);

  const secondPath = (await second.json()).expensePath;
  await page.goto(secondPath);
  await page.locator(".void-form summary").click();
  await page.getByLabel("Motivo").fill("Anulación de prueba");
  await page.getByRole("button", { name: "Confirmar anulación" }).click();
  await expect(page).toHaveURL(/saved=1/);
  expect(
    (
      await submit({
        ...invoice,
        installment: "2",
        dueDate: year + "-08-15",
        file,
      })
    ).status(),
  ).toBe(409);
});

test("the portable client uploads an attachment with spaces in its path", async ({
  baseURL,
}, info) => {
  const dir = info.outputPath("invoice fixtures");
  mkdirSync(dir, { recursive: true });
  const data = join(dir, "metadata.json");
  const pdf = join(dir, "factura de prueba, n.º 1.pdf");
  const year = info.project.name === "mobile" ? "2098" : "2097";
  writeFileSync(
    data,
    JSON.stringify({
      source: "pdf",
      provider: "Proveedor de prueba con acento · Energía",
      category: "Luz",
      dueDate: year + "-11-11",
      amount: "12.34",
    }),
  );
  writeFileSync(pdf, syntheticPdf(["CLI upload", info.project.name]));
  const run = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/upload-invoice.mjs", data, pdf],
        {
          env: {
            ...process.env,
            CASA_INVOICE_URL: baseURL,
            CASA_INVOICE_TOKEN: process.env.E2E_INVOICE_TOKEN,
          },
          encoding: "utf8",
        },
      ),
    );
  const first = run();
  expect(first).toMatchObject({
    status: "created",
    hasPdf: true,
    month: year + "-11",
  });
  expect(run()).toMatchObject({ status: "existing", url: first.url });
});
