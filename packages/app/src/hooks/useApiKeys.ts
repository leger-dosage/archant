import type { InferResponseType } from "hono/client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { CreateApiKeyInput } from "@archant/api/schemas/api-keys";

import { api, errorCodeOf, unwrap } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

const route = api["api-keys"];

export type ApiKeyData = InferResponseType<typeof route.$get, 200>["data"][number];

export type CreatedApiKeyData = InferResponseType<typeof route.$post, 201>["data"];

export function useApiKeys() {
	return useQuery({
		queryKey: queryKeys.apiKeys.all,
		queryFn: async () => (await unwrap(route.$get())).data,
	});
}

/** Creates a key; the answer holds it, shown once. */
export function useCreateApiKey() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: async (json: CreateApiKeyInput) => (await unwrap(route.$post({ json }))).data,
		onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys.all }),
	});
}

/** Revokes a key: the next request with it is refused. */
export function useRevokeApiKey() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: async (id: string) => (await unwrap(route[":id"].$delete({ param: { id } }))).data,
		onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys.all }),
		// Revoked in another tab: the list still shows it.
		onError: (error) =>
			errorCodeOf(error) === "NOT_FOUND"
				? queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys.all })
				: undefined,
	});
}
