/** Sure's two permissions of an API key: `read_write` includes `read`. */
export const API_KEY_SCOPES = ["read", "read_write"] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
