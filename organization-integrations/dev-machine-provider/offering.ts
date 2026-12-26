import { z } from "zod";

export const DEV_MACHINE_PROVIDER = "dev-machine-provider";

const kindName = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

export const offeringSchema = z
  .object({
    kinds: z.array(
      z
        .object({
          name: kindName,
          label: z.string().min(1),
          description: z.string().min(1),
        })
        .strict(),
    ),
    default_kind: kindName,
    region: z.string().min(1).optional(),
  })
  .strict();

export type Offering = z.infer<typeof offeringSchema>;

export const memberElectionSchema = z
  .object({
    kinds: z.array(kindName).optional(),
  })
  .strict();

export const provisionTestimonySchema = z
  .object({
    convergenceStanding: z.enum(["converged", "refused"]),
    convergenceReason: z.string(),
    kindStanding: z
      .record(
        kindName,
        z
          .object({
            standing: z.enum(["eligible", "ineligible", "undetermined"]),
            basis: z.string(),
            witnessedAt: z.iso.datetime(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export type OfferingJudgment = {
  convergenceStanding: "converged" | "refused";
  convergenceReason: string;
};

const refused = (convergenceReason: string): OfferingJudgment => ({ convergenceStanding: "refused", convergenceReason });

export function judgeOffering(offering: Offering | undefined): OfferingJudgment {
  if (offering === undefined) {
    return { convergenceStanding: "converged", convergenceReason: "declared-presence-realizes-no-world-resources" };
  }
  if (offering.kinds.length === 0) return refused("offering-kinds-empty");
  const names = new Set<string>();
  for (const kind of offering.kinds) {
    if (names.has(kind.name)) return refused("offering-kind-duplicated");
    names.add(kind.name);
  }
  if (!names.has(offering.default_kind)) return refused("offering-default-kind-undeclared");
  return { convergenceStanding: "converged", convergenceReason: "offering-declared" };
}
