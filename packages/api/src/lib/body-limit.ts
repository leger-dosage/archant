/** What a JSON or form body may hold; an upload's route sets its own limit. */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * What `/api/v1` takes in one request of attachments. Sure sets no total: here
 * the whole body is held in memory. Two files of the largest size fit; a
 * script sends more in several requests.
 */
export const MAX_ATTACHMENTS_BODY_BYTES = 25 * 1024 * 1024;
