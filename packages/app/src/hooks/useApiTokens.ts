import type { InferResponseType } from "hono/client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api, unwrap } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

const apiTokens = api["api-tokens"];

type ApiTokensData = InferResponseType<typeof apiTokens.$get, 200>["data"];
export type ApiTokenData = ApiTokensData[number];
type CreatedApiToken = InferResponseType<typeof apiTokens.$post, 201>["data"];

export function useApiTokens() {
	return useQuery({
		queryKey: queryKeys.apiTokens.all,
		queryFn: async () => (await unwrap(apiTokens.$get())).data,
	});
}

/** The secret stays in mutation state only until the one-time dialog is dismissed. */
export function useCreateApiToken() {
	const queryClient = useQueryClient();

	return useMutation({
		gcTime: 0,
		mutationFn: async (name: string): Promise<CreatedApiToken> =>
			(await unwrap(apiTokens.$post({ json: { name } }))).data,
		onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiTokens.all }),
	});
}

export function useRevokeApiToken() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: async (id: string) =>
			(await unwrap(apiTokens[":id"].$delete({ param: { id } }))).data,
		onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiTokens.all }),
	});
}
