import { z } from "zod";

export const paginationSchema = z.object({
	page: z.number().int(),
	per_page: z.number().int(),
	total_count: z.number().int(),
	total_pages: z.number().int(),
});
