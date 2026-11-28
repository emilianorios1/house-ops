import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { amountSchema, categories, dateSchema, shiftMonth } from "./money";

export const expenseValues = z.object({
  title: z.string().trim().min(1, "Escribí un nombre.").max(100),
  category: z.enum(categories),
  dueDate: dateSchema,
  amount: amountSchema.refine(
    (value) => value > 0n,
    "El importe debe ser mayor que cero.",
  ),
  extraordinary: amountSchema,
  notes: z.string().max(2000),
});

export function validExtraordinary(
  value: Pick<
    z.output<typeof expenseValues>,
    "extraordinary" | "amount" | "category"
  >,
) {
  return (
    value.extraordinary <= value.amount &&
    (value.category === "Expensas" || value.extraordinary === 0n)
  );
}

export const extraordinaryError =
  "Las extraordinarias deben ser parte de las expensas y no superar el total.";

export class RentPaymentConflict extends Error {}

export async function checkAffectedRents(
  tx: Prisma.TransactionClient,
  months: string[],
) {
  for (const month of new Set(months)) {
    const rent = await tx.rent.findUnique({
      where: { month },
      include: { payments: true },
    });
    if (!rent) continue;
    const prior = await tx.expense.aggregate({
      where: {
        archived: false,
        dueDate: {
          gte: new Date(`${shiftMonth(month, -1)}-01`),
          lt: new Date(`${month}-01`),
        },
      },
      _sum: { extraordinaryCents: true },
    });
    const credit =
      rent.creditOverrideCents ?? prior._sum.extraordinaryCents ?? 0n;
    const net = rent.grossCents > credit ? rent.grossCents - credit : 0n;
    const paid = rent.payments
      .filter((p) => !p.voided)
      .reduce((n, p) => n + p.amountCents, 0n);
    if (paid > net)
      throw new RentPaymentConflict(
        "Este cambio deja el alquiler del mes siguiente por debajo de los pagos registrados. Revisá esos pagos antes de corregir las extraordinarias.",
      );
  }
}
