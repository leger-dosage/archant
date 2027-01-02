import { z } from "zod";

import { API_KEY_SCOPES } from "@archant/data/api-key-scopes";

const API_KEY_NAME_MAX_LENGTH = 80;

// Shared with the creation dialog, whose resolver runs this same schema.
export const createApiKeySchema = z.object({
	name: z.string().trim().min(1).max(API_KEY_NAME_MAX_LENGTH),
	scope: z.enum(API_KEY_SCOPES),
});

export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;
