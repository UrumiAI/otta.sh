import { isWellFormedText } from "@urumi.ai/otta-domain";
import { CommerceInputError, utcInstant } from "../commerce/commerce-input.js";
import { decodeJsonToken, encodeJsonToken } from "./scaffold/base64url.js";

const MAX_LIMIT = 100;

export function requireLimit(limit: number = 25): number {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		throw new CommerceInputError("limit", `must be an integer between 1 and ${String(MAX_LIMIT)}`);
	}
	return limit;
}

/** Search text has the same bound whether sent directly or inside a cursor. */
export function isCursorSearch(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= 200 && isWellFormedText(value)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * All admin lists carry the active filter, page size and keyset position in
 * base64url JSON. The caller supplies the list's ID field, brand and filter
 * schema. Decoding a hand-edited token must never bypass those checks.
 */
export function listCursor<P extends { createdAt: string }, F extends object>(
	idKey: Exclude<keyof P, "createdAt"> & string,
	position: (createdAt: string, id: string) => P,
	revalidateFilter: (input: Record<string, unknown>) => F | null,
) {
	function decode(token: string, askedLimit: number): { pos: P; filter: F; limit: number } | null {
		let raw: unknown;
		try {
			raw = decodeJsonToken(token);
		} catch {
			return null;
		}
		if (!isRecord(raw)) return null;
		const { pos, filter, limit } = raw;
		if (!isRecord(pos) || !isRecord(filter)) return null;
		const id = pos[idKey];
		const createdAt = utcInstant(pos["createdAt"]);
		if (createdAt === null || typeof id !== "string" || id.length === 0 || id.length > 200)
			return null;
		const active = revalidateFilter(filter);
		if (active === null) return null;

		// Old tokens may omit their limit. Re-clamp even a decoded numeric limit.
		const size = typeof limit === "number" && Number.isFinite(limit) ? limit : askedLimit;
		return {
			pos: position(createdAt, id),
			filter: active,
			limit: Math.min(Math.max(Math.trunc(size), 1), MAX_LIMIT),
		};
	}

	return {
		encode(pos: P | null, filter: F, limit: number): string | null {
			if (pos === null) return null;
			return encodeJsonToken({
				pos: { createdAt: pos.createdAt, [idKey]: pos[idKey] },
				filter,
				limit,
			});
		},
		decode,

		/** Orders and products retry a refused cursor from the beginning and
		 * flag the response. Coupons call decode directly and reject instead. */
		resolve(asked: F, opts: { cursor?: string; limit?: number }, canonical: (filter: F) => string) {
			const limit = requireLimit(opts.limit);
			const first = { filter: asked, pos: null, limit };
			if (!opts.cursor) return { ...first, rejected: false };

			const page = decode(opts.cursor, limit);
			if (
				page === null ||
				(opts.limit !== undefined && opts.limit !== page.limit) ||
				(Object.keys(asked).length > 0 && canonical(asked) !== canonical(page.filter))
			)
				return { ...first, rejected: true };
			return { ...page, rejected: false };
		},
	};
}
