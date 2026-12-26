import { describe, expect, test } from "vitest";
import { sendFailureReason } from "../src/email/ctx-email-sender.js";

describe("sendFailureReason — local part after an SMTP continuation dash", () => {
	const to = "johnsmith@gmail.com";

	test('"550-johnsmith" hides the local part as "550-[address]"', () => {
		expect(sendFailureReason(new Error("550-johnsmith"), to)).toBe("550-[address]");
		expect(sendFailureReason(new Error("550-johnsmith mailbox unavailable"), to)).toBe(
			"550-[address] mailbox unavailable",
		);
	});

	test("the existing failure-word cases are still redacted", () => {
		expect(sendFailureReason(new Error("user unknown: johnsmith"), to)).toBe(
			"user unknown: [address]",
		);
		expect(sendFailureReason(new Error("recipient address rejected johnsmith"), to)).toBe(
			"recipient address rejected [address]",
		);
		expect(sendFailureReason(new Error("invalid recipients: johnsmith"), to)).toBe(
			"invalid recipients: [address]",
		);
	});
});
