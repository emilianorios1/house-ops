import { createHash, timingSafeEqual } from "node:crypto";
import { revalidatePath } from "next/cache";
import { MAX_PDF_BYTES, prepareDocument } from "@/lib/documents";
import { RentPaymentConflict } from "@/lib/expense-rules";
import { importInvoice, InvoiceConflict, invoiceFields } from "@/lib/invoices";

const maxBodyBytes = MAX_PDF_BYTES + 64 * 1024;

function reply(body: object, status: number) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: Request) {
  const digest = process.env.CASA_INVOICE_TOKEN_SHA256 ?? "";
  if (!/^[a-f0-9]{64}$/.test(digest))
    return reply({ error: "La carga asistida no está habilitada." }, 503);
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if (
    !token ||
    !timingSafeEqual(
      createHash("sha256").update(token).digest(),
      Buffer.from(digest, "hex"),
    )
  ) {
    return reply({ error: "La clave de carga no es válida." }, 401);
  }

  const contentType = request.headers.get("content-type");
  if (
    !request.body ||
    !contentType?.toLowerCase().startsWith("multipart/form-data;")
  )
    return reply({ error: "Enviá una factura como multipart/form-data." }, 415);

  let tooLarge = Number(request.headers.get("content-length")) > maxBodyBytes;
  let received = 0;
  let form: FormData;
  try {
    if (tooLarge) throw new Error("Body too large");
    const body = request.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > maxBodyBytes) {
            tooLarge = true;
            controller.error(new Error("Body too large"));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    form = await new Response(body, {
      headers: { "Content-Type": contentType },
    }).formData();
  } catch {
    return tooLarge
      ? reply({ error: "La solicitud supera el límite de carga." }, 413)
      : reply({ error: "No pudimos leer los campos de la factura." }, 400);
  }

  const entries = [...form.entries()];
  if (new Set(entries.map(([name]) => name)).size !== entries.length)
    return reply({ error: "Hay campos de factura repetidos." }, 400);
  const file = form.get("file");
  if (file !== null && !(file instanceof File))
    return reply({ error: "Adjuntá un archivo PDF válido." }, 400);
  if (file && file.size > MAX_PDF_BYTES)
    return reply({ error: "El PDF supera los 20 MB." }, 413);

  form.delete("file");
  const invoice = invoiceFields.safeParse({
    extraordinary: "0",
    ...Object.fromEntries(form),
  });
  if (!invoice.success)
    return reply(
      {
        error:
          invoice.error.issues[0]?.message ?? "Revisá los datos de la factura.",
      },
      400,
    );
  if (!file && invoice.data.source === "pdf")
    return reply({ error: "Falta adjuntar el PDF original." }, 400);

  let pdf: Awaited<ReturnType<typeof prepareDocument>> | undefined;
  if (file) {
    try {
      pdf = await prepareDocument(
        Buffer.from(await file.arrayBuffer()),
        file.name,
      );
    } catch {
      return reply({ error: "No pudimos leer el PDF original." }, 400);
    }
  }

  try {
    const result = await importInvoice(invoice.data, pdf);
    revalidatePath("/", "layout");
    return reply(
      {
        status: result.status,
        expensePath: "/expenses/" + result.id,
        month: invoice.data.dueDate.slice(0, 7),
        hasPdf: result.hasPdf,
      },
      result.status === "created" ? 201 : 200,
    );
  } catch (error) {
    if (
      error instanceof InvoiceConflict ||
      error instanceof RentPaymentConflict
    )
      return reply({ error: error.message }, 409);
    return reply(
      { error: "No pudimos guardar la factura. Probá otra vez." },
      503,
    );
  }
}
