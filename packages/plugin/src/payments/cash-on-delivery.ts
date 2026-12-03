/**
 * Cash on delivery's settings (ADR-0044), plain plugin kv beside the Stripe
 * keys, saved from the Cash on delivery group of the Store settings page.
 *
 *  - `settings:codEnabled` — the toggle. ONLY a stored `true` turns it on: a
 *    store that never saved it (every store before ADR-0044), a kv miss or any
 *    other value reads as OFF, so existing stores see no change.
 *  - `settings:codInstructions` — optional text shown to the buyer under the
 *    method at checkout and on the order page ("Please have the exact amount
 *    ready"). Plain text, at most {@link COD_INSTRUCTIONS_MAX} characters.
 *
 *  - `settings:codAutoCancelDays` — unpaid `awaiting_payment` orders older than
 *    this many days are cancelled by the `cod-auto-cancel` sweep leg. 0..365,
 *    default {@link DEFAULT_OFFLINE_AUTO_CANCEL_DAYS} (14); 0 turns it off.
 *  - `settings:codMaxOpenPerBuyer` / `settings:codMaxOpenPerClient` — caps on open
 *    COD orders per buyer email (default 3) and per client network (default 20 —
 *    carrier and office NAT put many honest buyers behind one address, ADR-0044
 *    §7; the network counts only `awaiting_payment` orders, #678). 0..100; 0
 *    means no cap.
 *  - `settings:codMaxUnitsPerOrder` — the most physical units ONE COD order may
 *    hold (default 10): an unpaid order holds its stock for the whole auto-cancel
 *    window, and one cart line may hold thousands, so without it one anonymous
 *    order could take a SKU's whole stock off sale for two weeks. 0..1000; 0 means
 *    no cap.
 *
 * WHERE THE TOGGLE IS ENFORCED. The domain checks it, inside
 * `createOrderFromCart`, for a FRESH placement only — so a same-key replay of an
 * order placed while COD was on still answers that order after it is switched
 * off (review finding 11). Checkout therefore always arms the gateway
 * (`resolvePaymentGateways`'s `cashOnDelivery: "always"`) and hands the domain the
 * policy read here ({@link readCodCheckoutPolicy}).
 *
 * NEVER A CARD-ONLY STORE'S PROBLEM (review finding 10). Every read a storefront
 * route makes here fails SOFT: a kv failure reads as COD off, logged once per
 * failed read, so `storefront/payment-config` and card checkout keep working.
 * The Settings page reads the raw values instead (it hides the form on a failure,
 * so a save cannot write a blank over them).
 */
import { DEFAULT_OFFLINE_AUTO_CANCEL_DAYS, type OfflineCap } from "@urumi.ai/otta-domain";
import { CashOnDeliveryGateway } from "@urumi.ai/otta-payments-cod";
import type { PluginContext } from "../types.js";

export const COD_ENABLED_KEY = "settings:codEnabled";
export const COD_INSTRUCTIONS_KEY = "settings:codInstructions";
export const COD_INSTRUCTIONS_MAX = 500;
export const COD_AUTO_CANCEL_DAYS_KEY = "settings:codAutoCancelDays";
export const COD_MAX_OPEN_PER_BUYER_KEY = "settings:codMaxOpenPerBuyer";
export const COD_MAX_OPEN_PER_CLIENT_KEY = "settings:codMaxOpenPerClient";
export const COD_MAX_UNITS_PER_ORDER_KEY = "settings:codMaxUnitsPerOrder";

/** The four whole-number COD settings' form field ids — what
 *  `saveCashOnDelivery`'s `numbers` is keyed by. A literal union, so a caller's
 *  map onto them (the MCP tool's) fails the typecheck on a rename. */
export type CodNumberField =
	| "codAutoCancelDays"
	| "codMaxOpenPerBuyer"
	| "codMaxOpenPerClient"
	| "codMaxUnitsPerOrder";

/** One whole-number COD setting: its key, its bounds and its default. */
export interface CodNumberSetting {
	readonly key: string;
	/** The form field's action id. */
	readonly field: CodNumberField;
	readonly label: string;
	readonly min: number;
	readonly max: number;
	readonly fallback: number;
}

export const COD_AUTO_CANCEL_DAYS: CodNumberSetting = {
	key: COD_AUTO_CANCEL_DAYS_KEY,
	field: "codAutoCancelDays",
	label: "Auto-cancel unpaid orders after (days)",
	min: 0,
	max: 365,
	fallback: DEFAULT_OFFLINE_AUTO_CANCEL_DAYS,
};
export const COD_MAX_OPEN_PER_BUYER: CodNumberSetting = {
	key: COD_MAX_OPEN_PER_BUYER_KEY,
	field: "codMaxOpenPerBuyer",
	label: "Most unpaid orders per buyer email",
	min: 0,
	max: 100,
	fallback: 3,
};
export const COD_MAX_OPEN_PER_CLIENT: CodNumberSetting = {
	key: COD_MAX_OPEN_PER_CLIENT_KEY,
	field: "codMaxOpenPerClient",
	label: "Most unpaid orders per network",
	min: 0,
	max: 100,
	// ADR-0044 §7 (round 2): NAT puts many buyers behind one address.
	fallback: 20,
};
export const COD_MAX_UNITS_PER_ORDER: CodNumberSetting = {
	key: COD_MAX_UNITS_PER_ORDER_KEY,
	field: "codMaxUnitsPerOrder",
	label: "Most items in one order",
	min: 0,
	max: 1000,
	fallback: 10,
};
/** The four, in the order the Settings form shows them. */
export const COD_NUMBER_SETTINGS: readonly CodNumberSetting[] = [
	COD_AUTO_CANCEL_DAYS,
	COD_MAX_OPEN_PER_BUYER,
	COD_MAX_OPEN_PER_CLIENT,
	COD_MAX_UNITS_PER_ORDER,
];

export type CodNumberValidation = { ok: true; value: number } | { ok: false; message: string };

/** A whole number within the setting's bounds — a number, or digits as text (a
 *  form's text field). Refused, never clamped. */
export function validateCodNumber(spec: CodNumberSetting, raw: unknown): CodNumberValidation {
	const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
	const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
		return {
			ok: false,
			message:
				`${spec.label} must be a whole number from ${String(spec.min)} to ${String(spec.max)}` +
				` — got ${text === "" ? "nothing" : `"${text}"`}.`,
		};
	}
	return { ok: true, value };
}

/** The stored value, or the default when none is stored or it is unusable. A kv
 *  failure propagates (the Settings page's read); see {@link readCodNumberSoft}. */
export async function readCodNumber(ctx: PluginContext, spec: CodNumberSetting): Promise<number> {
	const stored = await ctx.kv.get<unknown>(spec.key);
	if (stored === null || stored === undefined) return spec.fallback;
	const checked = validateCodNumber(spec, stored);
	return checked.ok ? checked.value : spec.fallback;
}

/** Whether the merchant turned cash on delivery on. A kv failure propagates. */
export async function readCodEnabled(ctx: PluginContext): Promise<boolean> {
	return (await ctx.kv.get<unknown>(COD_ENABLED_KEY)) === true;
}

/** The buyer-facing instructions, trimmed, or `null` when none were saved. */
export async function readCodInstructions(ctx: PluginContext): Promise<string | null> {
	const stored = await ctx.kv.get<unknown>(COD_INSTRUCTIONS_KEY);
	if (typeof stored !== "string") return null;
	const trimmed = stored.trim().slice(0, COD_INSTRUCTIONS_MAX);
	return trimmed.length === 0 ? null : trimmed;
}

/** What checkout hands the domain about cash on delivery right now (ADR-0044). */
export interface OfflinePolicy {
	enabled: boolean;
	/** 0 ⇒ no cap. */
	maxOpenPerBuyer: number;
	/** 0 ⇒ no cap. */
	maxOpenPerClient: number;
	/** The most physical units one COD order may hold. 0 ⇒ no cap. */
	maxUnitsPerOrder: number;
}

/** COD off: what any failed read means. */
export const OFFLINE_POLICY_OFF: OfflinePolicy = {
	enabled: false,
	maxOpenPerBuyer: COD_MAX_OPEN_PER_BUYER.fallback,
	maxOpenPerClient: COD_MAX_OPEN_PER_CLIENT.fallback,
	maxUnitsPerOrder: COD_MAX_UNITS_PER_ORDER.fallback,
};

/** Log a failed COD read, once per failure, naming what it falls back to. */
export function logCodReadFailure(where: string, err: unknown): void {
	console.error(
		`[otta] ${where}: the cash-on-delivery settings could not be read; treating cash on delivery as off:`,
		err instanceof Error ? err.message : String(err),
	);
}

/**
 * The toggle and the three caps, for a COD placement — FAIL-SOFT: a kv failure is
 * COD off (logged), never a thrown checkout. Four kv reads, made only when the
 * buyer chose cash on delivery.
 */
export async function readCodCheckoutPolicy(ctx: PluginContext): Promise<OfflinePolicy> {
	try {
		const [enabled, maxOpenPerBuyer, maxOpenPerClient, maxUnitsPerOrder] = await Promise.all([
			readCodEnabled(ctx),
			readCodNumber(ctx, COD_MAX_OPEN_PER_BUYER),
			readCodNumber(ctx, COD_MAX_OPEN_PER_CLIENT),
			readCodNumber(ctx, COD_MAX_UNITS_PER_ORDER),
		]);
		return { enabled, maxOpenPerBuyer, maxOpenPerClient, maxUnitsPerOrder };
	} catch (err) {
		logCodReadFailure("checkout", err);
		return OFFLINE_POLICY_OFF;
	}
}

/** The auto-cancel window in days (0 ⇒ off) — FAIL-SOFT to off: a sweep that
 *  cannot read the merchant's window must not cancel by a window they never set. */
export async function readCodAutoCancelDays(ctx: PluginContext): Promise<number> {
	try {
		return await readCodNumber(ctx, COD_AUTO_CANCEL_DAYS);
	} catch (err) {
		console.error(
			"[otta] the cash-on-delivery auto-cancel window could not be read; nothing is auto-cancelled this run:",
			err instanceof Error ? err.message : String(err),
		);
		return 0;
	}
}

/**
 * The gateway, when the merchant enabled it (or `always`); else `undefined`.
 * FAIL-SOFT: a toggle that cannot be read is COD off (logged), so a kv failure on
 * the COD keys never fails the card gateway resolved beside it.
 */
export async function codGatewayFromCtx(
	ctx: PluginContext,
	always = false,
): Promise<CashOnDeliveryGateway | undefined> {
	if (always) return new CashOnDeliveryGateway();
	try {
		if (await readCodEnabled(ctx)) return new CashOnDeliveryGateway();
	} catch (err) {
		logCodReadFailure("payment gateways", err);
	}
	return undefined;
}

/**
 * The last cash-on-delivery placement an OPEN-ORDER cap refused (#700): a JSON
 * object `{ at, caps }` — an ISO time and which cap(s) fired, `"buyer"` (per
 * buyer email) and/or `"network"` (per client network: an IPv4 address or an
 * IPv6 /48). Never the buyer's email or the network key. The buyer is told only
 * the neutral `OFFLINE_ORDER_LIMIT` copy, so without this the merchant could not
 * tell that, say, a mobile carrier's shared /48 is turning honest buyers away, nor
 * which cap to raise. Plain kv, written fail-soft; one small object, overwritten.
 *
 * THROTTLED, unlike the #677 email-failure record (written once per change of
 * outcome): every refusal could write, and the site's per-IP write limit keys an
 * IPv6 client by its /64 while the network cap counts its /48, so one /48 has
 * 65,536 rate-limit keys all refused by the same cap. A refusal naming the same
 * cap(s) as this isolate's last write less than {@link COD_CAP_REFUSAL_RECORD_MS}
 * ago writes nothing (no extra read: the memo is module scope, so the throttle
 * is per isolate, and a fresh isolate writes once more). The line's time is
 * therefore up to a minute stale, which is all "last refused at" needs. Cleared
 * when the Cash on delivery settings are saved ({@link clearCodCapRefusal}).
 */
export const COD_LAST_CAP_REFUSAL_KEY = "state:codLastCapRefusal";

/** A recorded cap refusal: when, and which cap(s). */
export interface CodCapRefusal {
	at: string;
	caps: readonly OfflineCap[];
}

const OFFLINE_CAPS: readonly OfflineCap[] = ["buyer", "network"];

/** How long a recorded cap refusal stands in for the next ones naming the same
 *  cap(s): see {@link COD_LAST_CAP_REFUSAL_KEY}. */
export const COD_CAP_REFUSAL_RECORD_MS = 60_000;

/** This isolate's last write of the record per cap set (at most three keys):
 *  what the throttle compares against. Per cap set, so refusals that alternate
 *  between sets cannot force a write each. */
const lastCapRefusalWrite = new Map<string, number>();

/** Forget the throttle's memo — for tests, which share one module across cases. */
export function resetCodCapRefusalThrottle(): void {
	lastCapRefusalWrite.clear();
}

/** Record a cap refusal, now — throttled (see {@link COD_LAST_CAP_REFUSAL_KEY}).
 *  Never throws: a lost record is a stale line in Settings, never a failed
 *  checkout. */
export async function recordCodCapRefusal(
	ctx: PluginContext,
	caps: readonly OfflineCap[],
	nowMs: number = Date.now(),
): Promise<void> {
	const known = OFFLINE_CAPS.filter((cap) => caps.includes(cap));
	const key = known.join(",");
	const lastMs = lastCapRefusalWrite.get(key);
	if (lastMs !== undefined && nowMs >= lastMs && nowMs - lastMs < COD_CAP_REFUSAL_RECORD_MS) {
		return;
	}
	try {
		const refusal: CodCapRefusal = { at: new Date(nowMs).toISOString(), caps: known };
		await ctx.kv.set(COD_LAST_CAP_REFUSAL_KEY, refusal);
		lastCapRefusalWrite.set(key, nowMs);
	} catch (err) {
		console.error(
			"[otta] checkout: the cash-on-delivery cap refusal could not be recorded for Settings:",
			err instanceof Error ? err.message : String(err),
		);
	}
}

/** Clear the record (and this isolate's memo), so the Settings line speaks only
 *  of refusals under the caps as last saved (#700). Never throws. */
export async function clearCodCapRefusal(ctx: PluginContext): Promise<void> {
	lastCapRefusalWrite.clear();
	try {
		await ctx.kv.delete(COD_LAST_CAP_REFUSAL_KEY);
	} catch (err) {
		console.error(
			"[otta] admin settings: the last cash-on-delivery cap refusal could not be cleared:",
			err instanceof Error ? err.message : String(err),
		);
	}
}

/** The last recorded cap refusal, or `undefined` when none, malformed or
 *  unreadable (fail-soft: the Settings line is left out). */
export async function readCodLastCapRefusal(
	ctx: PluginContext,
): Promise<CodCapRefusal | undefined> {
	let value: unknown;
	try {
		value = await ctx.kv.get<unknown>(COD_LAST_CAP_REFUSAL_KEY);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const { at, caps } = value as { at?: unknown; caps?: unknown };
	if (typeof at !== "string" || !Array.isArray(caps)) return undefined;
	const ms = Date.parse(at);
	if (!Number.isFinite(ms)) return undefined;
	const known = OFFLINE_CAPS.filter((cap) => caps.includes(cap));
	if (known.length === 0) return undefined;
	return { at: new Date(ms).toISOString(), caps: known };
}
