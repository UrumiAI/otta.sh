/**
 * The Reports page's charts and KPI deltas — pure builders over the report reads.
 *
 * HOW A CHART STATES MONEY WITHOUT A FORMATTER. em-dash's chart renderer strips
 * every `formatter` (with `rich`, `graphic` and `axisPointer`) as an XSS vector,
 * and a Block Kit response is JSON, so no function could cross anyway. Left alone,
 * an axis and a tooltip would print raw minor units (9900, not $99.00). So every
 * money figure a chart SHOWS is a string already formatted by `formatMoney`, and
 * the numbers it PLOTS stay integer minor units:
 *
 *  - the tooltip and bar labels read a third data dimension holding the formatted
 *    string (`encode: { tooltip: 2 }` / `label: 2`), which ECharts prints as is;
 *  - the money axis is a CATEGORY axis of formatted tick labels laid over the
 *    hidden value axis — with `boundaryGap: false` its N labels sit exactly on the
 *    value axis's N ticks, because both run 0..max in equal steps
 *    ({@link moneyAxis} picks the step, in integer minor units).
 *
 * No float ever touches a money value here; the only arithmetic on money is
 * integer addition and the round-step search over integer minor units.
 *
 * WHAT THE RENDERER CAN DRAW. `@emdash-cms/blocks` registers LineChart, BarChart
 * and PieChart with the Aria, AxisPointer, Grid and Tooltip components — no
 * legend, title, dataset or markLine. So a series' meaning is stated in a
 * `context` line beside the chart, never in a legend that would not render.
 *
 * COLOURS work on both themes: the Kumo palette's blue (identical in light and
 * dark) for the current period, and a mid grey for the comparison — the renderer
 * switches ECharts to its dark theme for axis text and grid lines on its own.
 */
import { formatDay, minorUnitDigits, orderStateCell } from "@urumi.ai/otta-admin-presentation";
import { formatMoney } from "../presentation/format-money.js";
import { type Currency, cents as toCents } from "../presentation/money.js";
import type { ChartBlock } from "../types.js";
import type {
	RevenueBucketWire,
	StatusCountWire,
	TopProductWire,
} from "./reporting-settings-surface.js";
import { dayCount, type ReportPeriod, shiftDay } from "./reports-period.js";

const MONEY_LOCALE = "en-US";

/** Kumo's categorical blue — the same hex in both themes. */
const BLUE = "#4290F0";
/** The comparison series: readable on white and on the dark admin, and quieter
 *  than any palette colour. */
const MUTED = "#A3A3A3";

/** Past this many days a day per point stops showing shape; the series folds into
 *  7-day groups instead, up to {@link MAX_WEEKLY_DAYS}. */
export const MAX_DAILY_POINTS = 92;

/** Past this many days the series folds into calendar months (≤ 15 points at the
 *  400-day cap). A month is also the grain the store can read a long period at
 *  cheaply — one document a month rather than a day document per day per currency
 *  (issue #572) — so such a period's revenue is ASKED for by month too. Up to here a
 *  week keeps the shape a month would flatten, and the day documents it is read from
 *  still fit the query budget. */
export const MAX_WEEKLY_DAYS = 186;

/** How a period of this many days is charted. */
export function seriesGranularity(days: number): "day" | "week" | "month" {
	if (days <= MAX_DAILY_POINTS) return "day";
	return days <= MAX_WEEKLY_DAYS ? "week" : "month";
}

// -- KPI deltas --------------------------------------------------------------

export type Trend = "up" | "down" | "neutral";

/**
 * The change from `previous` to `current`, as a card description — "+12% vs
 * previous 30 days" — and the arrow it earns.
 *
 * NO DIVISION BY ZERO, and no percentage that is not one: nothing then and
 * nothing now is "No change"; something now over nothing then has no
 * percentage at all ("No data in previous 30 days"), and an UNKNOWN previous
 * figure (a read that failed, or an average whose previous revenue is in another
 * currency) says so. An average over no previous orders is not passed here at
 * all: the card states "No data in …" itself rather than averaging nothing.
 * A change that rounds to 0% is neutral and unsigned, never "+0%".
 */
export function periodChange(
	current: number,
	previous: number | undefined,
	phrase: string,
): { description: string; trend?: Trend } {
	if (previous === undefined) return { description: "No comparison available" };
	if (previous === 0) {
		return current === 0
			? { description: `No change vs ${phrase}`, trend: "neutral" }
			: { description: `No data in ${phrase}` };
	}
	const percent = Math.round(((current - previous) / previous) * 100);
	if (percent === 0) return { description: `0% vs ${phrase}`, trend: "neutral" };
	return percent > 0
		? { description: `+${percent}% vs ${phrase}`, trend: "up" }
		: { description: `−${Math.abs(percent)}% vs ${phrase}`, trend: "down" };
}

// -- the over-time series ----------------------------------------------------

export interface TimePoint {
	/** The first day the point covers (`YYYY-MM-DD`). */
	startDay: string;
	/** Revenue in the charted currency, integer minor units. */
	revenueCents: number;
	/** Orders behind the revenue, across every currency (counts are comparable
	 *  across currencies; money is not). */
	orders: number;
}

export interface TimeSeries {
	granularity: "day" | "week" | "month";
	points: TimePoint[];
	/** False when any bucket came without `revenueOrderCount` — an older reader.
	 *  The orders chart then states the gap instead of drawing zeros. */
	ordersKnown: boolean;
}

/**
 * The period's buckets as a continuous series: one point per day — per 7-day group
 * from the period's first day past {@link MAX_DAILY_POINTS}, per calendar month past
 * {@link MAX_WEEKLY_DAYS} — with every empty point at zero.
 *
 * Zero-filling is this renderer's job: the report OMITS an empty period, and its
 * silence is exactly what says which points are zero. Groups start at the period's
 * own first day (not an ISO Monday), so a period and its equal-length comparison fold
 * into the same number of day or week points, index for index. A month point starts
 * at the period's own first day when the period starts mid-month, so the first and
 * last points cover only the days of them the period holds — and two equal-length
 * periods can then differ by a point; {@link alignedPrevious} pairs them by their END.
 */
export function timeBuckets(
	period: Pick<ReportPeriod, "fromDay" | "toDay">,
	buckets: readonly RevenueBucketWire[],
	currencyCode: string | undefined,
): TimeSeries {
	const days = dayCount(period.fromDay, period.toDay);
	const granularity = seriesGranularity(days);
	const monthly = granularity === "month";
	const step = granularity === "week" ? 7 : 1;
	const points: TimePoint[] = [];
	if (monthly) {
		const lastMonth = period.toDay.slice(0, 7);
		for (let month = period.fromDay.slice(0, 7); month <= lastMonth; month = nextMonth(month)) {
			const startDay = month === period.fromDay.slice(0, 7) ? period.fromDay : `${month}-01`;
			points.push({ startDay, revenueCents: 0, orders: 0 });
			// Tested before stepping on: the month after 9999-12 sorts before every other.
			if (month === lastMonth) break;
		}
	} else {
		for (let offset = 0; offset < days; offset += step) {
			points.push({ startDay: shiftDay(period.fromDay, offset), revenueCents: 0, orders: 0 });
		}
	}
	let ordersKnown = true;
	for (const bucket of buckets) {
		const day = bucket.bucketStart.slice(0, 10);
		const offset = dayCount(period.fromDay, day) - 1;
		const index = monthly ? monthsBetween(period.fromDay, day) : Math.floor(offset / step);
		// A month bucket starts on the month's 1st, which may be before a period that
		// starts mid-month: it still belongs to the first point.
		const point = !monthly && offset < 0 ? undefined : points[index];
		if (index < 0 || point === undefined) continue;
		if (bucket.currency === currencyCode) point.revenueCents += bucket.revenueCents;
		if (bucket.revenueOrderCount === undefined) ordersKnown = false;
		else point.orders += bucket.revenueOrderCount;
	}
	return { granularity, points, ordersKnown };
}

/**
 * The previous period's points, each with the index of the current point it is drawn
 * against. Day and week series pair index for index. Monthly ones are paired by their
 * END — the last month with the last month — because two equal-length periods can
 * differ by a point when one starts on a month's first day and the other on the day
 * before it: a previous series with an extra leading point folds it into its first
 * paired one, and one with a point fewer starts one index in.
 */
export function alignedPrevious(
	current: TimeSeries,
	previous: TimeSeries,
): { index: number; point: TimePoint }[] {
	const shift = current.points.length - previous.points.length;
	if (previous.granularity !== "month" || shift === 0) {
		return previous.points.map((point, index) => ({ index, point }));
	}
	if (shift > 0) return previous.points.map((point, i) => ({ index: i + shift, point }));
	const extra = -shift;
	const head = previous.points.slice(0, extra + 1);
	const merged: TimePoint = {
		startDay: head[0]!.startDay,
		revenueCents: head.reduce((sum, p) => sum + p.revenueCents, 0),
		orders: head.reduce((sum, p) => sum + p.orders, 0),
	};
	return [merged, ...previous.points.slice(extra + 1)].map((point, index) => ({ index, point }));
}

/** The `YYYY-MM` after this one. */
function nextMonth(month: string): string {
	const [year, mon] = month.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(year, mon, 1)).toISOString().slice(0, 7);
}

/** Whole calendar months from the month of `fromDay` to the month of `day`. */
function monthsBetween(fromDay: string, day: string): number {
	const [fy, fm] = fromDay.split("-").map(Number) as [number, number];
	const [y, m] = day.split("-").map(Number) as [number, number];
	return (y - fy) * 12 + (m - fm);
}

// -- the money axis ----------------------------------------------------------

/**
 * A money value axis — 0 to `max` in equal steps of `interval` minor units — and
 * its tick labels, each formatted as currency. The step is the smallest of
 * 1, 2, 2.5 or 5 × 10ⁿ minor units that splits the data into about four, so the
 * labels read as round amounts ($25, $50, not $21.25); a whole-unit label drops
 * its zero fraction ("$25", not "$25.00"). An all-zero series gets $0–$100.
 */
export function moneyAxis(
	maxCents: number,
	currency: Currency,
): { max: number; interval: number; labels: string[] } {
	const unit = 10 ** minorUnitDigits(currency);
	const empty = maxCents <= 0;
	const target = empty ? 100 * unit : maxCents;
	const interval = roundStep(target / 4);
	// Headroom: the top tick sits above the highest point, never on it.
	const ticks = empty ? 4 : Math.floor(target / interval) + 1;
	const labels: string[] = [];
	for (let i = 0; i <= ticks; i++) labels.push(axisMoney(i * interval, currency));
	return { max: ticks * interval, interval, labels };
}

/** The smallest 1/2/2.5/5 × 10ⁿ step (an integer, ≥ 1) at or above `raw`. */
function roundStep(raw: number): number {
	if (raw <= 1) return 1;
	const magnitude = 10 ** Math.floor(Math.log10(raw));
	for (const multiple of [1, 2, 2.5, 5, 10]) {
		const step = multiple * magnitude;
		if (Number.isInteger(step) && step >= raw) return step;
	}
	return 10 * magnitude;
}

/** `formatMoney`, minus a zero fraction: "$25.00" → "$25", "$2.50" stays. */
function axisMoney(amount: number, currency: Currency): string {
	const formatted = formatMoney(toCents(amount), currency, MONEY_LOCALE);
	return formatted.replace(/\.0+(?=\D*$)/, "");
}

// -- charts ------------------------------------------------------------------

/** Whether a series' first and last points fall in different calendar years. */
function crossesYear(series: TimeSeries): boolean {
	const first = series.points[0]?.startDay.slice(0, 4);
	return first !== undefined && first !== series.points.at(-1)?.startDay.slice(0, 4);
}

/** Whether the plotted points span more than one calendar year — either because a
 *  series crosses New Year on its own, or because `current` and `previous` sit in
 *  different calendar years (e.g. a full calendar year vs the year before, or
 *  1–30 Jan vs Dec). */
function spansYears(current: TimeSeries, previous: TimeSeries | undefined): boolean {
	if (crossesYear(current)) return true;
	if (previous === undefined) return false;
	if (crossesYear(previous)) return true;
	const currentYear = current.points[0]?.startDay.slice(0, 4);
	const previousYear = previous.points[0]?.startDay.slice(0, 4);
	return currentYear !== undefined && previousYear !== undefined && currentYear !== previousYear;
}

/** Show about six x labels whatever the point count. */
function labelInterval(points: number): number {
	return Math.max(0, Math.ceil(points / 6) - 1);
}

const CATEGORY_X = {
	type: "category",
	axisTick: { show: false },
	axisLine: { show: false },
} as const;

/**
 * Total sales over time: the current period as a blue line over a gradient fill,
 * and the previous period as a grey dashed line laid onto the SAME points (point
 * i of each), so the two read against each other day for day. Each tooltip row
 * states its money formatted, and the comparison row names its own date.
 */
export function salesChart(args: {
	current: TimeSeries;
	/** Absent: the previous period is not drawn at all. */
	previous: TimeSeries | undefined;
	currency: Currency;
}): ChartBlock {
	const { current, previous, currency } = args;
	// One format for both lines: either series crossing New Year — or the two
	// falling in different calendar years — puts the year on every label and
	// tooltip, so a tooltip never mixes "20 Dec 2025" and "10 Jan" or compares
	// "Jan" against "Jan".
	const withYear = spansYears(current, previous);
	const money = (amount: number): string => formatMoney(toCents(amount), currency, MONEY_LOCALE);
	const top = Math.max(
		0,
		...current.points.map((p) => p.revenueCents),
		...(previous?.points ?? []).map((p) => p.revenueCents),
	);
	const axis = moneyAxis(top, currency);
	const single = current.points.length <= 2;
	const line = {
		type: "line",
		showSymbol: single,
		symbolSize: 6,
		smooth: 0.25,
		smoothMonotone: "x",
		dimensions: ["point", "amount", "label"],
		encode: { x: 0, y: 1, tooltip: 2 },
	};
	return {
		type: "chart",
		block_id: "reports:sales-chart",
		config: {
			chart_type: "custom",
			height: 300,
			options: {
				aria: { enabled: true },
				grid: { left: gridLeft(axis.labels), right: 24, top: 16, bottom: 28 },
				tooltip: { trigger: "axis" },
				xAxis: {
					...CATEGORY_X,
					data: current.points.map((p) => pointLabel(p.startDay, current.granularity, withYear)),
					boundaryGap: false,
					axisLabel: { interval: labelInterval(current.points.length) },
				},
				yAxis: [
					{
						type: "value",
						min: 0,
						max: axis.max,
						interval: axis.interval,
						axisLabel: { show: false },
						splitLine: { lineStyle: { type: "dashed" } },
					},
					{
						type: "category",
						data: axis.labels,
						position: "left",
						boundaryGap: false,
						axisLine: { show: false },
						axisTick: { show: false },
						splitLine: { show: false },
					},
				],
				series: [
					{
						...line,
						name: "This period",
						z: 3,
						color: BLUE,
						lineStyle: { width: 2.5 },
						areaStyle: {
							color: {
								type: "linear",
								x: 0,
								y: 0,
								x2: 0,
								y2: 1,
								colorStops: [
									{ offset: 0, color: "rgba(66, 144, 240, 0.32)" },
									{ offset: 1, color: "rgba(66, 144, 240, 0)" },
								],
							},
						},
						data: current.points.map((p, i) => [i, p.revenueCents, money(p.revenueCents)]),
					},
					...(previous === undefined
						? []
						: [
								{
									...line,
									name: "Previous period",
									z: 2,
									color: MUTED,
									lineStyle: { width: 2, type: "dashed" },
									data: alignedPrevious(current, previous).map(({ index, point: p }) => [
										index,
										p.revenueCents,
										`${money(p.revenueCents)} · ${previousLabel(p.startDay, previous.granularity, withYear)}`,
									]),
								},
							]),
				],
			},
		},
	};
}

function previousLabel(
	day: string,
	granularity: "day" | "week" | "month",
	withYear: boolean,
): string {
	const label = pointLabel(day, granularity, withYear);
	return granularity === "week" ? `week of ${label}` : label;
}

const MONTH_FORMAT = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short" });
const MONTH_YEAR_FORMAT = new Intl.DateTimeFormat("en-GB", {
	timeZone: "UTC",
	month: "short",
	year: "numeric",
});

/** A point's label: its (first) day ("10 Jul"), or its month ("Jul 2026") on a monthly
 *  series. */
function pointLabel(day: string, granularity: "day" | "week" | "month", withYear: boolean): string {
	if (granularity !== "month") return formatDay(day, withYear);
	const at = new Date(`${day}T00:00:00.000Z`);
	if (Number.isNaN(at.getTime())) return day;
	return (withYear ? MONTH_YEAR_FORMAT : MONTH_FORMAT).format(at);
}

/** Room for the widest money tick label (≈7px a character at 12px). */
function gridLeft(labels: readonly string[]): number {
	return 16 + 7 * Math.max(...labels.map((l) => l.length));
}

/** Orders over time: one bar per point, the orders behind that point's revenue. */
export function ordersChart(current: TimeSeries): ChartBlock {
	return {
		type: "chart",
		block_id: "reports:orders-chart",
		config: {
			chart_type: "custom",
			height: 260,
			options: {
				aria: { enabled: true },
				grid: { left: 40, right: 16, top: 16, bottom: 28 },
				tooltip: { trigger: "axis" },
				xAxis: {
					...CATEGORY_X,
					data: current.points.map((p) =>
						pointLabel(p.startDay, current.granularity, crossesYear(current)),
					),
					axisLabel: { interval: labelInterval(current.points.length) },
				},
				yAxis: {
					type: "value",
					minInterval: 1,
					splitLine: { lineStyle: { type: "dashed" } },
				},
				series: [
					{
						type: "bar",
						name: "Paid orders",
						color: BLUE,
						barMaxWidth: 24,
						itemStyle: { borderRadius: [3, 3, 0, 0] },
						data: current.points.map((p) => p.orders),
					},
				],
			},
		},
	};
}

/** A colour per order state: live states in the palette, dead ends grey. */
const STATUS_COLOURS: Readonly<Record<string, string>> = {
	pending: "#F5B647",
	paid: BLUE,
	processing: "#8D58EE",
	shipped: "#50C3B6",
	delivered: "#00A63E",
	completed: "#00A63E",
	refunded: "#E8649D",
	partially_refunded: "#E8649D",
	failed: MUTED,
	cancelled: MUTED,
	expired: MUTED,
};

/**
 * Orders by status as a donut, largest slice first. Each slice is named in the
 * Orders screen's own words (`orderStateCell`) with its count, so the numbers
 * are on the chart rather than only in a tooltip.
 */
export function statusChart(statuses: readonly StatusCountWire[]): ChartBlock {
	const slices = statuses
		.filter((s) => s.orderCount > 0)
		.toSorted((a, b) => b.orderCount - a.orderCount || a.status.localeCompare(b.status));
	return {
		type: "chart",
		block_id: "reports:statuses-chart",
		config: {
			chart_type: "custom",
			height: 260,
			options: {
				aria: { enabled: true },
				tooltip: { trigger: "item" },
				series: [
					{
						type: "pie",
						name: "Orders",
						radius: ["50%", "75%"],
						center: ["50%", "50%"],
						padAngle: 2,
						itemStyle: { borderRadius: 4 },
						label: { show: true },
						data: slices.map((s) => ({
							name: `${orderStateCell(s.status)} (${s.orderCount})`,
							value: s.orderCount,
							...(STATUS_COLOURS[s.status] !== undefined
								? { itemStyle: { color: STATUS_COLOURS[s.status] } }
								: {}),
						})),
					},
				],
			},
		},
	};
}

/**
 * Top products as horizontal bars, best first, each labelled with what it sold.
 *
 * Ranked and labelled by revenue when the period has ONE currency. The products
 * report carries no currency of its own, so with several there is no honest
 * money figure to state per product: the bars then measure units sold and the
 * labels say only that.
 */
export function topProductsChart(
	products: readonly TopProductWire[],
	currency: Currency | undefined,
): ChartBlock {
	const label = (p: TopProductWire): string =>
		currency === undefined
			? `${p.qtySold} sold`
			: `${formatMoney(toCents(p.revenueCents), currency, MONEY_LOCALE)} · ${p.qtySold} sold`;
	return {
		type: "chart",
		block_id: "reports:top-chart",
		config: {
			chart_type: "custom",
			height: Math.max(140, 40 * products.length + 24),
			options: {
				aria: { enabled: true },
				grid: { left: 8, right: 132, top: 8, bottom: 8, containLabel: true },
				tooltip: { trigger: "item" },
				xAxis: { type: "value", show: false },
				yAxis: {
					type: "category",
					inverse: true,
					data: products.map((p) => p.titleSnapshot),
					axisTick: { show: false },
					axisLine: { show: false },
					axisLabel: { width: 160, overflow: "truncate" },
				},
				series: [
					{
						type: "bar",
						name: currency === undefined ? "Units sold" : "Sales",
						color: BLUE,
						barMaxWidth: 20,
						itemStyle: { borderRadius: [0, 4, 4, 0] },
						label: { show: true, position: "right" },
						dimensions: ["amount", "product", "label"],
						encode: { x: 0, y: 1, label: 2, tooltip: 2 },
						data: products.map((p, i) => [
							currency === undefined ? p.qtySold : p.revenueCents,
							i,
							label(p),
						]),
					},
				],
			},
		},
	};
}
