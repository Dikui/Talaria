import { z } from "zod";
import { OutputSourceSchema } from "./overlay.js";

export const ObservationWatchlistSchema = z.object({
  watchlistId: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  source: OutputSourceSchema,
  instrumentIds: z.array(z.string().min(1)),
  description: z.string().trim().max(500).optional(),
  snapshotId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
  active: z.boolean(),
});

export type ObservationWatchlist = z.infer<typeof ObservationWatchlistSchema>;
