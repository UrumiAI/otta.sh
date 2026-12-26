# /// script
# requires-python = ">=3.10"
# dependencies = ["z3-solver==5.5.0.0"]
# ///
"""Run with uv run scripts/check-invariants.py. No database required.

These checks cover small models written by hand from the design, not the TypeScript.
A pass means the modeled rules are consistent under the assumptions stated beside
each model. It says nothing about code that departs from its model, or about
invariants with no model here. The contract, race and crash tests check the code.

PROPOSED marks a model with at least one rule that main does not have. main may
already have an earlier form of the same behavior. The labeled models are stock
counts, movement replay, reservation settlement, the SKU rename carry, the tax zone
and rate-id fences, and refusing an exhausted edit timestamp. Checks without that label
describe rules main already follows, plus the unfenced tax zone race it still has.

Not every guard in a model is checked. Some are policy, or rest on an argument
written beside them, and the comments there say so. Others are not marked: they
state how storage behaves, or skip a step the invariant allows anyway.

The solver proves each step keeps its invariant. The tax checks enumerate schedules.
A counterexample is expected: it shows what fails without one rule.
"""

from collections import deque
from dataclasses import dataclass, replace
from itertools import permutations

from z3 import And, Bools, If, Implies, Ints, Not, Or, Solver, sat, unsat

PROPOSED = "[PROPOSED]"
print("Checking models, not the TypeScript. [PROPOSED] marks a model with at least one rule "
      "that is not on main. main may have an earlier form.")


def prove(name, assumptions, conclusion):
    # Contradictory assumptions would prove any conclusion, so find values that satisfy
    # them first. Those values need not be a state the modeled steps can reach.
    premises = Solver()
    premises.set(timeout=10000)
    premises.add(assumptions)
    result = premises.check()
    if result != sat:
        detail = "they contradict each other" if result == unsat else premises.reason_unknown()
        raise AssertionError(f"{name}: assumptions are {result}, {detail}")

    solver = Solver()
    solver.add(assumptions, Not(conclusion))
    solver.set(timeout=10000)
    result = solver.check()
    if result != unsat:
        detail = solver.reason_unknown() if str(result) == "unknown" else solver.model()
        raise AssertionError(f"{name}: {result} {detail}")
    print("proved", name)


# PROPOSED stock counts. main makes the same writes except that its restock does not
# check for room, so the range below can be exceeded there. The induction needs every
# step, so the whole model is labeled. The SKU rename carry also adds to this count. It
# has its own model below, and main does not check for room there either.
# An atomic inventory revision remembers available and reserved units together.
# 'net' is the opening count plus receipts minus removals and committed sales.
# The range is an assumption on the initial data and a postcondition of each
# accepted step. Every intermediate add/subtract is exact in this range.
LIMIT = 2**53 - 1
available, held, net, qty, old = Ints("available held net qty old")


def valid(a, h, n):
    return And(0 <= a, 0 <= h, a + h == n, n <= LIMIT)


prove(f"{PROPOSED} stock seed", And(0 <= qty, qty <= LIMIT), valid(qty, 0, qty))
for name, guard, da, dh, dn in [
    ("reserve", qty <= available, -qty, qty, 0),
    ("adjust", And(old > 0, old <= held, qty - old <= available), old - qty, qty - old, 0),
    ("release", qty <= held, qty, -qty, 0),
    ("commit", qty <= held, 0, -qty, -qty),
    ("remove", qty <= available, -qty, 0, -qty),
    ("restock", available + qty + held <= LIMIT, qty, 0, qty),
]:
    prove(f"{PROPOSED} stock {name}", And(valid(available, held, net), qty > 0, guard),
          valid(available + da, held + dh, net + dn))

# PROPOSED movement replay. A bounded ring on the stock document remembers recent
# movements, and each movement has its own claim document. main can evict an answer
# before the claim records it. Claims left by such a writer are outside this model:
# the proposal refuses the ones it cannot tell apart.
# Project the movement ring onto one arbitrary (ledger, key). "writes" counts
# successful inventory CAS operations for that key, including recorded refusals.
# Other keys can fill the ring or evict this entry. A crash or rejected CAS is a
# stutter. A retry must read a new revision. Claims are durable and never deleted.
# The stock document exists throughout, so a claim that records an unknown SKU
# without a stock write is outside this model.
writes, = Ints("writes")
present, recorded, full, fills, evicts = Bools("present recorded full fills evicts")


def once(count, in_ring, on_claim, saturated):
    return And(0 <= count, count <= 1,
               (count == 1) == Or(in_ring, on_claim),
               Implies(And(on_claim, Not(in_ring)), saturated))


prove(f"{PROPOSED} movement empty ledger", True, once(0, False, False, False))
before = once(writes, present, recorded, full)
# On a full ring, a writer rechecks the claim after reading the stock revision.
# Between that read and a winning CAS a peer cannot insert/evict a witness
# without changing the revision. A pending result is copied before eviction.
can_apply = And(Not(present), Not(And(full, recorded)))
prove(f"{PROPOSED} movement apply at most once", And(before, can_apply),
      once(writes + 1, True, recorded, Or(full, fills)))
prove(f"{PROPOSED} movement record result", And(before, present), once(writes, present, True, full))
prove(f"{PROPOSED} movement competing append", And(before, Implies(evicts, And(full, present, recorded))),
      once(writes, If(evicts, False, present), recorded, Or(full, fills)))

# allocateCents uses nonnegative effective weights (ones for the all-zero
# case) with positive sum W. One quotient and remainder per bucket satisfy
# T*w_i = q_i*W + r_i. Track their sums over a prefix of arbitrary length.
# This covers the allocation arithmetic alone, not tax, coupon or refund sums.
T, W, w, q, r, n, weights, bases, remainders = Ints("T W w q r n weights bases remainders")


def prefix(size, mass, allocated, residue):
    return And(size >= 0, mass >= 0, allocated >= 0, residue >= 0,
               T * mass == allocated * W + residue,
               If(size == 0, residue == 0, residue < size * W))


prove("allocation starts empty", True, prefix(0, 0, 0, 0))
sums = prefix(n, weights, bases, remainders)
prove("allocation prefix", And(T >= 0, W > 0, sums, w >= 0, q >= 0,
                               T * w == q * W + r, 0 <= r, r < W),
      prefix(n + 1, weights + w, bases + q, remainders + r))
# Giving one unit to each of the first 'left' distinct sorted indices is
# possible and restores the total regardless of how tied fractions sort.
left = T - bases
prove("allocation leftover fits and conserves", And(T >= 0, W > 0, sums, n > 0, weights == W),
      And(0 <= left, left < n, bases + left == T))

# Payment rounding for the table's only non-unit increment. The two
# asymmetric error bounds encode rounding up on an exact half.
amount, = Ints("amount")
rounded = ((2 * amount + 10) / 20) * 10
prove("payment increment 10", And(0 <= amount, amount <= LIMIT),
      And(0 <= rounded, rounded <= LIMIT, rounded % 10 == 0,
          -4 <= rounded - amount, rounded - amount <= 5,
          ((2 * rounded + 10) / 20) * 10 == rounded))

# For a parseable edit token, elapsed milliseconds are ordered integers. The
# calendar, Date parsing, and ISO serialization are outside the model. The
# PROPOSED part is refusing a write at the end of the Date range. The proof only
# shows that no later valid timestamp exists to assign.
DATE_LIMIT = 8_640_000_000_000_000
prior_ms, clock_ms, alternative_ms = Ints("prior_ms clock_ms alternative_ms")
next_ms = If(clock_ms > prior_ms, clock_ms, prior_ms + 1)
prove("edit watermark is the earliest valid successor", And(
    -DATE_LIMIT <= prior_ms, prior_ms < DATE_LIMIT,
    -DATE_LIMIT <= clock_ms, clock_ms <= DATE_LIMIT,
), And(
    -DATE_LIMIT <= next_ms, next_ms <= DATE_LIMIT, prior_ms < next_ms, clock_ms <= next_ms,
    Implies(And(alternative_ms > prior_ms, alternative_ms >= clock_ms), next_ms <= alternative_ms),
))
prove(f"{PROPOSED} edit watermark range exhaustion has no valid successor", And(
    prior_ms == DATE_LIMIT, alternative_ms <= DATE_LIMIT,
), alternative_ms <= prior_ms)

# The unfenced tax zone race that main has today.
# An existing empty zone and a declared class. A rate writer checks the
# zone then inserts the rate. An administrator scans rates then deletes an
# unused zone. Each read is accurate, but they access separate documents.
# Simplify each operation to its two relevant storage steps.
orphans = []
for order in permutations(("check zone", "insert rate", "scan rates", "drop zone")):
    if order.index("check zone") > order.index("insert rate"):
        continue
    if order.index("scan rates") > order.index("drop zone"):
        continue
    zone, rate = True, False
    for step in order:
        if step == "check zone":
            may_create = zone
        elif step == "insert rate":
            rate = may_create
        elif step == "scan rates":
            may_delete = not rate
        elif may_delete:
            zone = False
    if rate and not zone:
        orphans.append(order)
if len(orphans) != 4:
    raise AssertionError(orphans)
print("counterexample on main, unfenced tax zone (4 of 6 schedules):", " → ".join(orphans[0]))


# PROPOSED tax zone fence. A rate writer records on the zone the class revision it
# will write to. Replacing that marker, or deleting the zone, first advances the
# recorded class revision so the older write loses.
# Admin zone protocol. Each writer can run one attempt for the same zone, and a
# deleter can run one attempt. Re-run with the writers on distinct classes and
# on the same class. A failed CAS ends that attempt. Two writers suffice to
# exercise replacement, including abandonment of a registered write. Every
# step can interleave with a peer or crash immediately before or after it.
#
# A revision is modeled as a non-reused counter, including a fence CAS that
# writes identical data. The scan must observe a rate that survives throughout
# it. We abstract it to an empty/nonempty read after the fence. If the scan
# and CAS are followed by a successful delete, no new marker could have been
# registered between the zone read and the CAS. Pure
# contention and unrelated class mutations can also make CAS attempts fail.
# Excluded are raw port calls that bypass fencing, older versions that drop the
# marker, rate-id ownership, preexisting orphans, class deletion, shipping methods,
# retry exhaustion, paginated scan implementation and zone recreation.
@dataclass(frozen=True)
class TaxState:
    zone: int = 1
    revisions: tuple = (1, 1)
    rates: tuple = (False, False)
    marker: tuple | None = None
    # phase, pinned class revision, pinned zone revision, observed marker
    writers: tuple = ((0, 0, 0, None), (0, 0, 0, None))
    # phase, pinned zone revision, observed marker
    delete: tuple = (0, 0, None)


def updated(values, index, value):
    return values[:index] + (value,) + values[index + 1:]


def fence_class(state, marker):
    if marker is None:
        return state
    cls, revision = marker
    if state.revisions[cls] != revision:
        return state
    return replace(state, revisions=updated(state.revisions, cls, revision + 1))


def tax_steps(state, classes, omit):
    for writer, cls in enumerate(classes):
        phase, revision, zone, marker = state.writers[writer]
        if phase == 5:
            continue

        def writer_step(label, snapshot, next_state=state):
            return f"writer {writer + 1} {label}", replace(
                next_state, writers=updated(state.writers, writer, snapshot)
            )

        if phase:
            yield writer_step("crashes", (5, 0, 0, None))
        if phase == 0 and not state.rates[cls]:
            yield writer_step("pins class", (1, state.revisions[cls], 0, None))
        # No check covers this zone guard. Without it, registering would recreate a
        # deleted zone, and recreation is excluded above.
        elif phase == 1 and state.zone:
            yield writer_step("pins zone", (2, revision, state.zone, state.marker))
        elif phase == 2:
            fenced = state if omit == "replacement fence" else fence_class(state, marker)
            next_phase = 5 if marker == (cls, revision) else 3
            yield writer_step("checks previous marker", (next_phase, revision, zone, marker), fenced)
        elif phase == 3 and zone == state.zone:
            yield writer_step(
                "registers", (4, revision, zone, marker),
                replace(state, marker=(cls, revision), zone=state.zone + 1),
            )
        elif phase == 4 and revision == state.revisions[cls]:
            yield writer_step(
                "embeds", (5, 0, 0, None),
                replace(state, revisions=updated(state.revisions, cls, revision + 1),
                        rates=updated(state.rates, cls, True)),
            )

    phase, zone, marker = state.delete
    if 0 < phase < 4:
        yield "deleter crashes", replace(state, delete=(4, 0, None))
    if phase == 0 and state.zone:
        yield "deleter pins zone", replace(state, delete=(1, state.zone, state.marker))
    elif phase == 1:
        fenced = state if omit == "delete fence" else fence_class(state, marker)
        yield "deleter checks marker", replace(fenced, delete=(2, zone, marker))
    elif phase == 2 and not any(state.rates):
        yield "deleter scans empty", replace(state, delete=(3, zone, marker))
    elif phase == 3 and zone == state.zone:
        yield "deleter removes zone", replace(state, zone=0, marker=None, delete=(4, 0, None))


def search_tax(classes, omit=None):
    start = TaxState()
    todo = deque([(start, ())])
    seen = {start}
    while todo:
        state, trace = todo.popleft()
        if not state.zone and any(state.rates):
            return len(seen), trace
        for label, successor in tax_steps(state, classes, omit):
            if successor not in seen:
                seen.add(successor)
                todo.append((successor, (*trace, label)))
    return len(seen), None


for layout in ((0, 1), (0, 0)):
    visited, orphan = search_tax(layout)
    if orphan is not None:
        raise AssertionError(f"{PROPOSED} fenced tax orphan: " + " → ".join(orphan))
    print(f"checked {PROPOSED} fenced tax zone {layout}: {visited} states, no orphan")
for disabled_fence in ("delete fence", "replacement fence"):
    _, orphan = search_tax((0, 1), omit=disabled_fence)
    if orphan is None:
        raise AssertionError(f"negative control failed to expose missing {disabled_fence}")
    print(f"counterexample {PROPOSED} tax zone without {disabled_fence}: " + " → ".join(orphan))


# PROPOSED rate-id takeover fence. main has the lease and the takeover without it.
# Cross-class rate-id takeover after a pending claim lease expires. The old
# writer may reassert before or after the takeover reads the owner. Reassertion
# moves the owner revision and records the exact class revision. Takeover fences
# that guard, checks for a backing rate and compares against the owner revision
# it read. The new create can then embed in its own class. Check the intermediate
# state before the old writer's potentially interrupted claim settlement.
def claim_handoff(omit_fence):
    old_steps = ("reassert", "embed")
    new_steps = ("read owner", "fence", "read backer", "adopt owner")
    schedules = 0
    for order in permutations((*old_steps, *new_steps)):
        if tuple(step for step in order if step in old_steps) != old_steps:
            continue
        if tuple(step for step in order if step in new_steps) != new_steps:
            continue
        schedules += 1
        owner, owner_revision, class_revision = "old", 1, 1
        guard = old_rate = old_reasserted = False
        for step in order:
            if step == "reassert" and owner == "old":
                owner_revision += 1
                old_reasserted = guard = True
            elif step == "embed" and old_reasserted and class_revision == 1:
                old_rate = True
                class_revision += 1
            elif step == "read owner":
                snapshot, guarded = owner_revision, guard
            elif step == "fence" and guarded and not omit_fence and class_revision == 1:
                class_revision += 1
            elif step == "read backer":
                unbacked = not old_rate
            elif step == "adopt owner" and snapshot == owner_revision and unbacked:
                owner = "new"
            if owner == "new" and old_rate:
                return schedules, order
    return schedules, None


schedules, dual_owner = claim_handoff(omit_fence=False)
if dual_owner is not None:
    raise AssertionError(f"{PROPOSED} guarded rate-id takeover: " + " → ".join(dual_owner))
print(f"checked {PROPOSED} guarded rate-id takeover: {schedules} schedules, no old rate under a new owner")
_, dual_owner = claim_handoff(omit_fence=True)
if dual_owner is None:
    raise AssertionError("negative control failed to expose unfenced rate-id takeover")
print(f"counterexample {PROPOSED} rate-id takeover without its fence: "
      + " → ".join(step for step in dual_owner if step != "fence"))


# PROPOSED rate-id settlement: promote only the claim revision this create wrote.
# The old embed already succeeded. Its live write overlaps a delete and same-id,
# same-class replacement. The delete removes the embed. Claim release is omitted: a
# pending claim is left behind and can be adopted in the same class, and once the
# claim is live the old create has no write left.
# At issue is the older promotion retry that followed the newest same-class
# pending revision. The property protects a registered replacement guard until
# its embed. It is tested after every step, because the first promotion would strip
# the guard too if it were not pinned to its own revision. The embed checks its class
# and not the claim, so a lost guard would not stop it. The negative control lets the
# retry strip it.
def late_claim_settlement(follow_replacement):
    old_steps = ("promote old", "read replacement claim", "retry promotion")
    replacement_steps = ("unembed old", "claim replacement", "reassert replacement", "embed replacement")
    schedules = 0
    for order in permutations((*old_steps, *replacement_steps)):
        if tuple(step for step in order if step in old_steps) != old_steps:
            continue
        if tuple(step for step in order if step in replacement_steps) != replacement_steps:
            continue
        schedules += 1
        owner_revision, setting, backer = 1, "old pending", "old"
        snapshot, old_refused, registered = None, False, False
        for step in order:
            if step == "promote old":
                old_refused = owner_revision != 1
                if not old_refused:
                    owner_revision += 1
                    setting = "old live"
            elif step == "unembed old":
                backer = None
            elif step == "claim replacement":
                owner_revision += 1
                setting = "new pending"
            elif step == "reassert replacement" and setting == "new pending":
                owner_revision += 1
                setting = "new guarded"
                registered = True
            elif step == "embed replacement" and registered:
                backer = "new"
            elif step == "read replacement claim" and old_refused:
                if setting in ("new pending", "new guarded"):
                    snapshot = owner_revision
            elif step == "retry promotion" and owner_revision == snapshot:
                if follow_replacement:
                    setting = "old live"
            if registered and backer != "new" and setting != "new guarded":
                return schedules, order[:order.index(step) + 1]
    return schedules, None


schedules, late_promotion = late_claim_settlement(follow_replacement=False)
if late_promotion is not None:
    raise AssertionError(f"{PROPOSED} late promotion modified a replacement claim: " + " → ".join(late_promotion))
print(f"checked {PROPOSED} late rate-id promotion: {schedules} schedules, no loss of an unbacked replacement guard")
_, late_promotion = late_claim_settlement(follow_replacement=True)
if late_promotion is None:
    raise AssertionError("negative control failed to expose stale rate-id promotion")
print(f"counterexample {PROPOSED} late rate-id promotion that follows the replacement claim: " + " → ".join(late_promotion))


# PROPOSED reservation settlement. On main a cart release and a commit can each
# decide on a different document.
# Inductive settlement projection for one reservation on one existing SKU,
# once its immutable id and index exist. A batch is one SKU CAS for distinct
# reservation ids. Other entries cannot change this reservation's evidence and
# can force a CAS retry. Stock here is the share attributed to this reservation;
# other reservations and independent movements are omitted. Cart settlement
# chooses on the SKU. Once adopted, settlement chooses on the index and later
# prunes the SKU. A cart cannot adopt without a successful reservation in the
# caller workflow. Hold deadlines, cart/order orchestration, records left by older
# versions and whether a retry ever runs are outside this projection.
NONE, CART, ADOPTED = range(3)
CLAIMED, OK, REJECTED = range(3)
UNDECIDED, COMMITTED, RELEASED, FAILED = range(4)


@dataclass(frozen=True)
class Settlement:
    # revision pins a SKU read even while key and index calls interleave.
    revision: object
    hold: object
    key: object
    marker: object
    index: object
    free: object
    units: object
    sold: object
    # Ghost values count decisions and effects, and remember adoption history.
    decisions: object
    effects: object
    adopted: object


opening, pinned, requested = Ints("opening pinned requested_settlement")
settlement = Settlement(
    *Ints("sku_revision hold key marker index free units sold decisions effects"),
    Bools("ever_adopted")[0],
)


def settlement_valid(s):
    return And(
        0 <= s.revision,
        Or(s.hold == NONE, s.hold == CART, s.hold == ADOPTED),
        Or(s.key == CLAIMED, s.key == OK, s.key == REJECTED),
        Or(s.marker == UNDECIDED, s.marker == COMMITTED, s.marker == RELEASED),
        Or(s.index == UNDECIDED, s.index == COMMITTED, s.index == RELEASED, s.index == FAILED),
        0 <= s.free, 0 <= s.units, 0 <= s.sold,
        s.free + s.units + s.sold == opening,
        0 <= opening, opening <= LIMIT,
        (s.hold == NONE) == (s.units == 0),
        Implies(s.hold == ADOPTED, And(s.adopted, s.key == OK)),
        Implies(s.adopted, And(s.key == OK, s.hold != CART, s.marker == UNDECIDED)),
        Implies(s.marker != UNDECIDED,
                And(s.hold == NONE, Or(s.index == UNDECIDED, s.index == s.marker))),
        Implies(Or(s.marker != UNDECIDED, s.index == COMMITTED, s.index == RELEASED), s.key == OK),
        Implies(s.index == FAILED, And(s.key == REJECTED, s.marker == UNDECIDED, Not(s.adopted))),
        Implies(And(s.index != UNDECIDED, s.hold != NONE), Or(s.hold == ADOPTED, s.index == FAILED)),
        Implies(And(s.hold == NONE, s.key == OK), Or(s.marker != UNDECIDED, s.index != UNDECIDED)),
        Implies(s.sold > 0, Or(s.marker == COMMITTED, s.index == COMMITTED)),
        s.decisions == If(Or(s.marker != UNDECIDED, s.index != UNDECIDED), 1, 0),
        s.effects == If(And(s.decisions == 1, s.index != FAILED, s.hold == NONE), 1, 0),
    )


def sku_write(s, **changes):
    return replace(s, revision=s.revision + 1, **changes)


def remove_hold(s, terminal, **changes):
    return sku_write(
        s, hold=NONE, units=0,
        free=s.free + If(terminal == COMMITTED, 0, s.units),
        sold=s.sold + If(terminal == COMMITTED, s.units, 0),
        effects=s.effects + If(terminal == FAILED, 0, 1), **changes,
    )


def decide_cart(s, terminal):
    return remove_hold(s, terminal, marker=terminal, decisions=s.decisions + 1)


s = settlement
initial = Settlement(0, NONE, CLAIMED, UNDECIDED, UNDECIDED, opening, 0, 0, 0, 0, False)
prove(f"{PROPOSED} settlement starts without a decision", And(0 <= opening, opening <= LIMIT),
      settlement_valid(initial))
# A write lands only on the revision it read. That is an assumption about storage:
# dropping this guard from a step below would not make that step's proof fail. The
# proofs about opposing cart requests and adoption, further down, do use it.
live_revision = pinned == s.revision
normal_terminal = Or(requested == COMMITTED, requested == RELEASED)
decided_cart = decide_cart(s, requested)
can_adopt = And(live_revision, s.hold == CART, s.key == OK)
adopted_cart = sku_write(s, hold=ADOPTED, adopted=True)
settlement_steps = [
    # Key and index CAS are first-writer-wins. If a refusal wins while a reserve
    # writer is parked after reading the key, a temporary cart hold can still
    # appear. It can only be rolled back, because it has no successful key.
    ("settlement reserve", And(live_revision, s.hold == NONE,
                               Or(s.key == CLAIMED, s.key == REJECTED),
                               qty > 0, qty <= s.free),
     sku_write(s, hold=CART, free=s.free - qty, units=qty)),
    ("settlement reserve success", And(s.key == CLAIMED, s.hold == CART), replace(s, key=OK)),
    ("settlement reserve refusal", s.key == CLAIMED, replace(s, key=REJECTED)),
    ("settlement adopt", can_adopt, adopted_cart),
    # Only a cart hold can be adjusted. Shrinking an adopted one could free units whose
    # commit is already recorded on the index.
    ("settlement adjust", And(live_revision, s.hold == CART,
                              qty > 0, qty <= s.free + s.units),
     sku_write(s, units=qty, free=s.free + s.units - qty)),
    ("settlement cart CAS", And(live_revision, s.hold == CART, s.key == OK, normal_terminal),
     decided_cart),
    ("settlement archive cart witness", And(s.marker != UNDECIDED, s.index == UNDECIDED),
     replace(s, index=s.marker)),
    ("settlement compact archived witness", And(live_revision, s.marker != UNDECIDED,
                                               s.index == s.marker),
     sku_write(s, marker=UNDECIDED)),
    ("settlement decide adopted on index", And(s.hold == ADOPTED, s.index == UNDECIDED,
                                               normal_terminal),
     replace(s, index=requested, decisions=s.decisions + 1)),
    # A refused reserve returns its units first, then records the refusal. A writer
    # records it only after seeing no hold, but a parked reserve can still add one
    # between those two calls, so the index step does not require its absence.
    ("settlement return refused units", And(live_revision, s.hold == CART, s.key == REJECTED),
     remove_hold(s, FAILED)),
    ("settlement decide rollback on index", And(s.key == REJECTED, s.index == UNDECIDED),
     replace(s, index=FAILED, decisions=s.decisions + 1)),
    ("settlement prune index winner", And(live_revision, s.hold != NONE,
                                          Or(s.index == COMMITTED, s.index == RELEASED)),
     remove_hold(s, s.index)),
    ("settlement crash or refused CAS", True, s),
]
# The invariant alone would accept a commit whose units went back to free stock. So check
# what each step records and what it leaves held. A step missing from these tables must
# keep both. Free stock never changes under a recorded commit. With the invariant, that
# settles where the units go: a commit sells them and any other outcome returns them.
records = {"settlement cart CAS": requested, "settlement decide adopted on index": requested,
           "settlement decide rollback on index": FAILED}
leaves_held = {"settlement reserve": qty, "settlement adjust": qty, "settlement cart CAS": 0,
               "settlement return refused units": 0, "settlement prune index winner": 0}


def outcome(s):
    return If(s.marker != UNDECIDED, s.marker, s.index)


for name, guard, successor in settlement_steps:
    recorded_outcome = outcome(successor)
    prove(f"{PROPOSED} {name}", And(settlement_valid(s), guard), And(
        settlement_valid(successor),
        recorded_outcome == records.get(name, outcome(s)),
        successor.units == leaves_held.get(name, s.units),
        Implies(recorded_outcome == COMMITTED, successor.free == s.free),
    ))


def counterexample(name, scenario, property_holds):
    solver = Solver()
    solver.set(timeout=10000)
    solver.add(scenario, Not(property_holds))
    if solver.check() != sat:
        raise AssertionError(f"negative control failed: {name}")
    print("counterexample", name)


# Expiry lists a reservation only while its index is undecided, apart from one whose
# expiry was already claimed. Returning refused units before recording the refusal
# keeps them findable if the writer stops between the two. This covers one writer's own
# rollback. If a second caller adds its hold after the refusal is fully recorded and
# then stops, expiry misses those units. A retry of the same reserve may return them,
# but the cart refuses that retry after checkout. settlement_valid permits this state.
def findable(s):
    return Or(s.hold == NONE, s.index == UNDECIDED)


def record_refusal(s):
    return replace(s, index=FAILED, decisions=s.decisions + 1)


refused = And(settlement_valid(s), s.hold == CART, s.key == REJECTED, s.index == UNDECIDED)
returned = remove_hold(s, FAILED)
prove(f"{PROPOSED} settlement refused units are returned before the index is final", refused, And(
    returned.free == s.free + s.units, returned.index == UNDECIDED,
    findable(returned), findable(record_refusal(returned)),
))
counterexample(f"{PROPOSED} settlement refusal recorded first hides units from expiry",
               refused, findable(record_refusal(s)))


# Two opposing requests can pin the same cart-held revision and both observe
# the successful reserve key. Whichever CAS wins advances that revision and
# removes the hold. The losing request must read the winner on retry: it sees
# the SKU marker while it exists and the matching index even after compaction.
first, second = Ints("first_terminal second_terminal")
first_write = decide_cart(s, first)
first_archive = replace(first_write, index=first_write.marker)
first_compact = sku_write(first_archive, marker=UNDECIDED)
prove(f"{PROPOSED} settlement opposing cart requests cannot both win the same SKU revision",
      And(settlement_valid(s), s.hold == CART, s.key == OK, live_revision,
          Or(first == COMMITTED, first == RELEASED),
          Or(second == COMMITTED, second == RELEASED), first != second),
      And(
          first_write.revision != pinned,
          first_write.hold == NONE,
          first_write.marker == first,
          first_archive.index == first_write.marker,
          first_compact.hold == NONE,
          first_compact.marker == UNDECIDED,
          first_compact.index == first,
          first_compact.index != second,
          first_compact.effects == 1,
      ))


# Concrete crash and stale deliveries. These states are built by hand from the same
# helpers as the steps above, not taken from settlement_steps.
start = Settlement(0, NONE, CLAIMED, UNDECIDED, UNDECIDED, 3, 0, 0, 0, 0, False)
reserved = sku_write(start, hold=CART, free=2, units=1)
cart = replace(reserved, key=OK)
paid = decide_cart(cart, COMMITTED)
archived = replace(paid, index=paid.marker)
compacted = sku_write(archived, marker=UNDECIDED)
prove(f"{PROPOSED} settlement crash replay after SKU commit can archive and compact", opening == 3,
      And(settlement_valid(paid), settlement_valid(archived), settlement_valid(compacted),
          compacted.index == COMMITTED, compacted.free == 2, compacted.sold == 1))
recreated = sku_write(compacted, hold=CART, free=1, units=1)
counterexample(f"{PROPOSED} settlement without terminal-key reread, delayed reserve recreates committed hold",
               And(opening == 3, settlement_valid(compacted)), settlement_valid(recreated))
unwitnessed = sku_write(paid, marker=UNDECIDED)
counterexample(f"{PROPOSED} settlement without archive before compaction, committed outcome disappears",
               And(opening == 3, settlement_valid(paid)), settlement_valid(unwitnessed))
adopted = sku_write(cart, hold=ADOPTED, adopted=True)
blind_release = decide_cart(adopted, RELEASED)
# A cart release that read the hold before adoption still has the old revision pinned.
prove(f"{PROPOSED} settlement adoption invalidates old cart release CAS",
      And(settlement_valid(s), can_adopt), adopted_cart.revision != pinned)
counterexample(f"{PROPOSED} settlement without SKU revision check, stale cart release destroys adopted hold",
               And(opening == 3, settlement_valid(adopted)), settlement_valid(blind_release))


# PROPOSED SKU rename carry. main has an earlier form that neither checks the target
# for room nor checks it for a receipt before stamping the source.
# One positive-quantity carry for a committed catalog intent and two distinct SKUs.
# Both documents have atomic, non-reused revisions. Project the target receipt ring
# onto this token and assume it survives through the last replay. The receipt loss
# counterexample below shows why that matters. An old source
# read is pinned before reading the receipt:
# a peer that establishes a receipt from an unstamped source must first change
# that source revision. This is argued here, not checked: the stamp step assumes there
# is no receipt. Target credit reads capacity and receipt at one revision.
# The code credits the quantity it stamped without rereading the source, and clears the
# stamp without rereading the receipt. Both rely on clearing only after the credit lands.
# Stock writes preserve the carry metadata. A crash or refused CAS stutters.
# Product and allocation leases, token collisions, ring eviction, a second carry from
# the same source and stock changes on the source are outside the
# induction. Completion still depends on capacity and a successful recovery run.
@dataclass(frozen=True)
class Carry:
    source: object
    source_held: object
    target: object
    target_held: object
    stamp: object
    receipt: object
    source_rev: object
    target_rev: object
    # Ghost credit count and combined opening stock plus independent stock changes.
    credits: object
    net: object


def carry_valid(s):
    in_flight = If(s.receipt, 0, s.stamp)
    return And(
        valid(s.source, s.source_held, s.source + s.source_held),
        valid(s.target, s.target_held, s.target + s.target_held),
        0 <= s.stamp, s.stamp <= LIMIT,
        0 <= s.source_rev, 0 <= s.target_rev,
        0 <= s.credits, s.credits <= 1, s.receipt == (s.credits == 1),
        s.source + s.source_held + s.target + s.target_held + in_flight == s.net,
    )


# Waiting for the source to have no holds is policy. Units are conserved without it,
# so no check covers it.
def can_stamp(s):
    return And(s.source > 0, s.source_held == 0, s.stamp == 0, Not(s.receipt))


def stamp_source(s):
    return replace(s, source=0, stamp=s.source, source_rev=s.source_rev + 1)


def can_credit(s):
    return And(s.stamp > 0, Not(s.receipt), s.target + s.target_held + s.stamp <= LIMIT)


def credit_target(s):
    return replace(
        s, target=s.target + s.stamp, receipt=True,
        credits=s.credits + 1, target_rev=s.target_rev + 1,
    )


def clear_stamp(s):
    return replace(s, stamp=0, source_rev=s.source_rev + 1)


def change_target_stock(s, free_delta, held_delta=0):
    return replace(
        s, target=s.target + free_delta, target_held=s.target_held + held_delta,
        net=s.net + free_delta + held_delta, target_rev=s.target_rev + 1,
    )


source, source_held, target, target_held, stamp = Ints(
    "carry_source carry_source_held carry_target carry_target_held carry_stamp"
)
source_rev, target_rev, credits, net = Ints("carry_source_rev carry_target_rev carry_credits carry_net")
receipt, = Bools("carry_receipt")
s = Carry(source, source_held, target, target_held, stamp, receipt, source_rev, target_rev, credits, net)
carry_qty, held_qty, source_pin, target_pin, delta_free, delta_held = Ints(
    "carry_qty carry_held_qty carry_source_pin carry_target_pin carry_delta_free carry_delta_held"
)
initial = Carry(carry_qty, 0, 0, 0, 0, False, 0, 0, 0, carry_qty)
prove(f"{PROPOSED} carry starts before stamping", And(0 < carry_qty, carry_qty <= LIMIT), carry_valid(initial))
changed_target = change_target_stock(s, delta_free, delta_held)
carry_steps = [
    ("carry atomically stamps source",
     And(source_pin == s.source_rev, can_stamp(s)), stamp_source(s)),
    ("carry atomically credits with receipt",
     And(target_pin == s.target_rev, can_credit(s)), credit_target(s)),
    ("carry acknowledges credit by clearing stamp",
     And(source_pin == s.source_rev, s.stamp > 0, s.receipt), clear_stamp(s)),
    ("carry permits independent target stock writes", valid(
        changed_target.target, changed_target.target_held,
        changed_target.target + changed_target.target_held,
    ), changed_target),
]
for name, guard, successor in carry_steps:
    prove(f"{PROPOSED} {name}", And(carry_valid(s), guard), carry_valid(successor))

# Two peers completing the same carry can read the same target revision.
# Once the winning CAS lands, the stale write loses and a fresh read sees credit.
credited = credit_target(s)
prove(f"{PROPOSED} carry credit fences a parked completion and a fresh retry", And(
    carry_valid(s), target_pin == s.target_rev, can_credit(s),
), And(target_pin != credited.target_rev, Not(can_credit(credited)), credited.credits == 1))

# Fill the target while the carry's CAS is parked, reserve some of that stock, then
# remove stock one unit short of the required space and finally make room. The
# older CAS stays invalid throughout.
stamped = stamp_source(initial)
filled = change_target_stock(stamped, LIMIT)
reserved = change_target_stock(filled, -held_qty, held_qty)
one_short = change_target_stock(reserved, 1 - carry_qty)
has_room = change_target_stock(one_short, -1)
credited = credit_target(has_room)
cleared = clear_stamp(credited)
source_refilled = replace(cleared, source=LIMIT, net=cleared.net + LIMIT, source_rev=cleared.source_rev + 1)
capacity_scenario = And(1 < carry_qty, carry_qty <= LIMIT, 0 <= held_qty, held_qty <= LIMIT - carry_qty)
prove(f"{PROPOSED} carry waits for whole capacity and recovers once there is room", capacity_scenario, And(
    carry_valid(stamped), carry_valid(reserved), carry_valid(one_short), carry_valid(has_room),
    can_credit(stamped), stamped.target_rev != reserved.target_rev,
    Not(can_credit(reserved)), Not(can_credit(one_short)), has_room.stamp == carry_qty,
    can_credit(has_room), carry_valid(credited), carry_valid(cleared),
    cleared.target + cleared.target_held == LIMIT, cleared.stamp == 0, cleared.credits == 1,
))
# Lose the answer after clearing, then restock the source.
prove(f"{PROPOSED} carry replay preserves a post-clear source restock", capacity_scenario, And(
    carry_valid(source_refilled), Not(can_stamp(source_refilled)), Not(can_credit(source_refilled)),
))

counterexample(f"{PROPOSED} carry capacity that ignores holds admits unsafe stock",
               And(capacity_scenario, reserved.target + reserved.stamp <= LIMIT),
               carry_valid(credit_target(reserved)))
counterexample(f"{PROPOSED} carry accounting that always counts the stamp double-counts credit",
               capacity_scenario,
               credited.source + credited.target + credited.target_held + credited.stamp == credited.net)
first_credit = credit_target(stamped)
forgotten_receipt = replace(first_credit, receipt=False)
counterexample(f"{PROPOSED} carry receipt loss lets a retry credit the still-stamped quantity again",
               And(carry_qty > 0, can_credit(stamped), can_credit(forgotten_receipt)),
               credit_target(forgotten_receipt).credits <= 1)
