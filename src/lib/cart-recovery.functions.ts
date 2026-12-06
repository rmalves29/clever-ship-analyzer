import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireAppAuth } from "./app-auth";

export const getCartRecoveryReportFn = createServerFn({ method: "POST" })
  .middleware([requireAppAuth])
  .validator((data: unknown) =>
    z
      .object({
        since: z.string().datetime({ offset: true }),
        before: z.string().datetime({ offset: true }),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { getCartRecoveryReport } = await import("./cart-recovery.server");
    return getCartRecoveryReport({ since: data.since, before: data.before });
  });
