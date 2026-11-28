import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const production = "https://casa.bordarteuniformes.com.ar";
const fields = [
  "source",
  "provider",
  "category",
  "dueDate",
  "amount",
  "extraordinary",
  "reference",
  "installment",
];
const [metadataPath, filePath, extra] = process.argv.slice(2);

function upload() {
  if (!metadataPath || extra)
    throw new Error(
      "Uso: node scripts/upload-invoice.mjs datos.json [factura.pdf]",
    );

  const token = process.env.CASA_INVOICE_TOKEN;
  if (!token || !/^[!-~]+$/.test(token))
    throw new Error("Configurá CASA_INVOICE_TOKEN como credencial privada.");
  const origin = new URL(process.env.CASA_INVOICE_URL ?? production);
  if (
    origin.href !== origin.origin + "/" ||
    (origin.origin !== production &&
      !(
        origin.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(origin.hostname)
      ))
  )
    throw new Error("El destino debe ser Casa o una instancia local.");

  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  if (
    !metadata ||
    typeof metadata !== "object" ||
    Array.isArray(metadata) ||
    Object.entries(metadata).some(
      ([field, value]) =>
        !fields.includes(field) ||
        typeof value !== "string" ||
        /\p{Cc}/u.test(value),
    )
  )
    throw new Error("Usá sólo los campos de factura documentados como texto.");

  const absoluteFile = filePath ? resolve(filePath) : undefined;
  if (absoluteFile && !metadata.reference)
    metadata.reference =
      "sha256:" +
      createHash("sha256").update(readFileSync(absoluteFile)).digest("hex");
  const options = [
    ["url", origin.origin + "/api/invoices"],
    ["header", "Authorization: Bearer " + token],
    ["write-out", "\n%{http_code}"],
    ...Object.entries(metadata).map(([name, value]) => [
      "form-string",
      name + "=" + value,
    ]),
  ];
  if (absoluteFile) {
    if (/\p{Cc}/u.test(absoluteFile))
      throw new Error("El nombre del PDF no es válido.");
    const escaped = absoluteFile.replace(/[\\"]/g, "\\$&");
    options.push(["form", 'file=@"' + escaped + '";type=application/pdf']);
  }

  // Read configuration on stdin so neither credentials nor invoice data appear in argv.
  const config = options
    .map(([name, value]) => name + " = " + JSON.stringify(value))
    .join("\n");
  const response = spawnSync(
    process.platform === "win32" ? "curl.exe" : "curl",
    ["--disable", "--silent", "--max-time", "60", "--config", "-"],
    { input: config + "\n", encoding: "utf8" },
  );
  if (response.status !== 0)
    throw new Error(
      "No se confirmó la respuesta de Casa. Podés reintentar con los mismos datos.",
    );

  const separator = response.stdout.lastIndexOf("\n");
  const status = Number(response.stdout.slice(separator + 1));
  let data;
  try {
    data = JSON.parse(response.stdout.slice(0, separator));
  } catch {
    throw new Error(
      "Casa devolvió una respuesta inesperada (HTTP " + status + ").",
    );
  }
  if (![200, 201].includes(status))
    throw new Error(
      "HTTP " + status + ": " + (data.error ?? "Casa rechazó la carga."),
    );
  const { expensePath, ...result } = data;
  if (
    typeof expensePath !== "string" ||
    !/^\/expenses\/[a-z0-9]+$/.test(expensePath)
  )
    throw new Error("Casa no devolvió un enlace al gasto.");
  console.log(JSON.stringify({ ...result, url: origin.origin + expensePath }));
}

try {
  upload();
} catch (error) {
  console.error(
    error instanceof Error && !(error instanceof SyntaxError) && !error.code
      ? error.message
      : "No pudimos leer los archivos de la factura.",
  );
  process.exitCode = 1;
}
