import {
	CountingIdGen,
	FixedClock,
	InMemoryInventoryStore,
	InMemoryOrderStore,
	recordReturnContract,
} from "@urumi.ai/otta-domain/testing";

recordReturnContract(
	() => {
		const clock = new FixedClock(new Date("2026-07-10T00:00:00.000Z"));
		return {
			orderStore: new InMemoryOrderStore({ idGen: new CountingIdGen("oi"), clock }),
			inventoryStore: new InMemoryInventoryStore({ idGen: new CountingIdGen("inv"), clock }),
			clock,
		};
	},
	{ dialect: "fake" },
);
