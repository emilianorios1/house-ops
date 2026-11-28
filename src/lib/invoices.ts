import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { z } from "zod";
import { audit } from "./audit";
import { db } from "./db";
import { persistDocument, prepareDocument } from "./documents";
import {
  checkAffectedRents,
  expenseValues,
  extraordinaryError,
  validExtraordinary,
} from "./expense-rules";
import { shiftMonth, utcDate } from "./money";

const actor = "Codex · Facturas";
const pendingNote =
  "Comprobante pendiente. Importe y vencimiento verificados en el correo.";

export const invoiceFields = expenseValues
  .omit({ title: true, notes: true })
  .extend({
    source: z.enum(["pdf", "gmail"]),
    provider: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/[\p{L}\p{N}]/u)
      .regex(/^[^\p{Cc}]+$/u),
    reference: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/[\p{L}\p{N}]/u)
      .regex(/^[^\p{Cc}]+$/u),
    installment: z
      .string()
      .regex(/^[1-9]\d{0,2}$/)
      .optional(),
  })
  .strict()
  .refine(validExtraordinary, extraordinaryError);

export class InvoiceConflict extends Error {}

function normalize(value: string) {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export async function importInvoice(
  invoice: z.output<typeof invoiceFields>,
  pdf?: Awaited<ReturnType<typeof prepareDocument>>,
) {
  const { category, provider, reference, installment, source } = invoice;
  const dueDate = utcDate(invoice.dueDate);
  const month = invoice.dueDate.slice(0, 7);
  const providerName = normalize(provider);
  const identity = createHash("sha256")
    .update(JSON.stringify([providerName, normalize(reference)]))
    .digest("hex");
  const family = "invoice:" + identity + ":";
  const referenceKind = /^(gmail|sha256):/i.test(reference)
    ? "fallback"
    : "provider";
  const sourceKey = family + referenceKind + ":" + (installment ?? "0");

  async function save(tx: Prisma.TransactionClient) {
    const expenses = await tx.expense.findMany({
      where: {
        OR: [
          { sourceKey },
          ...(pdf ? [{ document: { is: { sha256: pdf.sha256 } } }] : []),
          {
            category,
            dueDate: {
              gte: utcDate(month + "-01"),
              lt: new Date(shiftMonth(month, 1) + "-01T00:00:00Z"),
            },
          },
        ],
      },
      include: { document: { select: { sha256: true } } },
    });
    const candidates = expenses.filter((expense) => {
      if (expense.sourceKey === sourceKey) return true;

      const sameDate = expense.dueDate.getTime() === dueDate.getTime();
      const otherInstallment =
        installment !== undefined &&
        expense.sourceKey?.startsWith(family) &&
        !expense.sourceKey.endsWith(":0") &&
        !expense.sourceKey.endsWith(":" + installment) &&
        !sameDate;
      if (otherInstallment) return false;
      if (pdf && expense.document?.sha256 === pdf.sha256) return true;

      const title = normalize(expense.title);
      return (
        title === providerName ||
        title === normalize(category) + " " + providerName ||
        (sameDate && expense.amountCents === invoice.amount)
      );
    });
    if (candidates.length > 1)
      throw new InvoiceConflict(
        "Hay varios gastos que podrían corresponder a esta factura.",
      );

    const existing = candidates[0];
    if (existing) {
      if (existing.archived)
        throw new InvoiceConflict(
          "Hay un gasto anulado que podría corresponder a esta factura.",
        );
      if (
        existing.category !== category ||
        existing.dueDate.getTime() !== dueDate.getTime() ||
        existing.amountCents !== invoice.amount ||
        existing.extraordinaryCents !== invoice.extraordinary ||
        (existing.sourceKey?.startsWith("invoice:") &&
          existing.sourceKey !== sourceKey &&
          !(pdf && existing.document?.sha256 === pdf.sha256) &&
          !(
            !existing.document &&
            (referenceKind === "fallback" ||
              existing.sourceKey.includes(":fallback:"))
          ))
      ) {
        throw new InvoiceConflict(
          "El gasto existente tiene otros datos. Revisalo en Casa.",
        );
      }
      if (pdf && existing.document && existing.document.sha256 !== pdf.sha256)
        throw new InvoiceConflict("El gasto existente tiene otro comprobante.");
      const sameProvider =
        normalize(existing.title) === providerName ||
        normalize(existing.title) === normalize(category) + " " + providerName;
      if (
        !sameProvider &&
        existing.sourceKey !== sourceKey &&
        !(pdf && existing.document?.sha256 === pdf.sha256)
      ) {
        throw new InvoiceConflict(
          "Hay un gasto similar con otro nombre. Revisalo en Casa.",
        );
      }
      if (!pdf || existing.documentId)
        return {
          status: "existing",
          id: existing.id,
          hasPdf: !!existing.documentId,
        } as const;
      const document = await persistDocument(tx, pdf, actor, source);
      const after = await tx.expense.update({
        where: { id: existing.id, version: existing.version },
        data: {
          documentId: document.id,
          sourceKey: existing.sourceKey ?? sourceKey,
          notes:
            existing.sourceKey?.startsWith("invoice:") &&
            existing.notes === pendingNote
              ? ""
              : existing.notes,
          version: { increment: 1 },
        },
      });
      const { document: _document, ...before } = existing;
      await audit(
        tx,
        actor,
        "expense.update",
        "expense",
        after.id,
        before,
        after,
      );
      return { status: "attached", id: after.id, hasPdf: true } as const;
    }

    const expense = await tx.expense.create({
      data: {
        title: category + " · " + provider,
        category,
        dueDate,
        amountCents: invoice.amount,
        extraordinaryCents: invoice.extraordinary,
        sourceKey,
        notes: pdf ? "" : pendingNote,
      },
    });
    if (invoice.extraordinary > 0n)
      await checkAffectedRents(tx, [shiftMonth(month, 1)]);
    let saved = expense;
    if (pdf) {
      const document = await persistDocument(tx, pdf, actor, source);
      saved = await tx.expense.update({
        where: { id: expense.id },
        data: { documentId: document.id },
      });
    }
    await audit(tx, actor, "expense.create", "expense", saved.id, null, saved);
    return {
      status: "created",
      id: saved.id,
      hasPdf: !!saved.documentId,
    } as const;
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.$transaction(save, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        !["P2002", "P2034"].includes(error.code)
      )
        throw error;
    }
  }
}
