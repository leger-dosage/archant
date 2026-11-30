import { z } from "zod";

export const createApiTokenSchema = z.strictObject({
	name: z.string().trim().min(1).max(80),
});

export const apiTokenIdSchema = z.string().min(1).max(255);
