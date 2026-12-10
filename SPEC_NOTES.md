# SPEC_NOTES — Night Watch (Mission 01, BYTE CITY AI Hackathon / RUET CSE Fest 2K27)

Ground truth: `tools/ps.txt` (Problem Statement, §-numbered) and `tools/rl.txt` (Rule Language,
§-numbered), plus `problem_set/Night_Watch_Night_0.json`. Section refs below are to those files.
Where the two documents disagree, the Problem Statement wins (it is the contract the grader uses).

---

## 1. Endpoints, schemas, status codes, error codes

### 1.1 Endpoints (PS §5)

| Method | Path | Purpose | Success body | Status |
|---|---|---|---|---|
| GET | `/health` | readiness probe; grader waits up to 90 s | `{"status":"ok"}` | 200 |
| POST | `/decide` | one event in, one response out | see §1.4 | 200 / 400 / 409 / 422 |

No other endpoint is required. Grader calls only these two.

### 1.2 HTTP behaviour (PS §5.1)

| Reply | Grader treatment |
|---|---|
| 200 + valid body | compared field by field |
| 400 or 409 + error body | correct only if expected answer is that error with same code (PS §8.4) |
| 422 `COMPILATION_FAILED` | allowed **only** on SESSION_START and RULES_UPDATE (RL §1.8) |
| any other status / non-JSON body | every check on that event fails |
| no response within 8 s | timeout → every check fails; event has no effect on money |
| server down | every check until recovery fails; no reruns |

### 1.3 Request schema (PS §7)

Envelope on every event: `session_id` (string), `seq` (integer), `type` (string),
`ts` (timestamp), `received_at` (timestamp).

Timestamps always `YYYY-MM-DDTHH:MM:SS+06:00`, whole seconds, Bangladesh time (PS §7.2).
`received_at` is never earlier than `ts` but is delayed by varying amounts → **no order**.
No rule and no pipeline step uses `received_at` (PS §7.2).
"Fields that are not listed in this document may appear on any event. Ignore them." (PS §7.2)

Event types and their required fields besides the envelope (PS §7.3):

| type | fields besides envelope | money? |
|---|---|---|
| `SESSION_START` | `config` | no |
| `SESSION_END` | — | no |
| `RULES_UPDATE` | `rules` | no |
| `ANALYST_VERDICT` | `ref_seq`, `verdict` | no (but has money effect, §10.4) |
| `LOGIN` | `customer`, `device_id`, `geo`, `success` | no |
| `SIM_SWAP` | `customer` | no |
| `DEVICE_CHANGE` | `customer`, `old_device_id`, `new_device_id` | no |
| `PASSWORD_RESET` | `customer`, `device_id`, `method` | no |
| `BENEFICIARY_ADD` | `customer`, `beneficiary` | no |
| `TRANSFER` | `customer`, `account_id`, `amount`, `rail`, `device_id`, `geo`, `counterparty`, `memo` (opt) | **out** |
| `MFS_CASHOUT` | `customer`, `account_id`, `amount`, `agent_id`, `geo`, `memo` (opt) | **out** |
| `CARD_TXN` | `customer`, `account_id`, `amount`, `card_id`, `merchant`, `entry_mode` | **out** |
| `BILL_PAY` | `customer`, `account_id`, `amount`, `biller_category` | **out** |
| `SALARY_CREDIT` | `customer`, `account_id`, `amount`, `source` | **in** |
| `REMITTANCE_IN` | `customer`, `account_id`, `amount`, `source_country` | **in** |

Money direction (PS §10.1): "Only two event types bring money into an account: SALARY_CREDIT and
REMITTANCE_IN. Every other event type that carries an amount takes money out". So the money-out set
is {TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY}.

Blocks (PS §7.5–7.7):

- customer: `id`, `segment`, `age_band`, `account_age_days`, `last_active_days`, `avg_monthly_out`,
  `home_geo`. Profile never changes within a night. Each customer owns exactly one account.
- counterparty: `account_id`, `bank`, `name`, `first_seen` (date `YYYY-MM-DD` or null). **The key
  itself is required** even when the value is null.
- merchant: `id`, `category`, `country`. beneficiary: `account_id`, `bank`, `name`.
- config: `night_start`, `night_end`, `hold_capacity_per_hour`, `gap_timeout_ms`,
  `accounts` [{account_id, customer_id, balance}], `rules` (ruleset in English).

Enums: `rail` ∈ NPSB|BEFTN|RTGS|INTERNAL; `segment` ∈ STUDENT|SALARIED|BUSINESS|ELDERLY|
EXPAT_FAMILY|GENERAL; `age_band` ∈ 18-25|26-35|36-45|46-59|60+; `entry_mode` ∈ ONLINE|POS;
`success` boolean; `verdict` ∈ FRAUD|LEGIT; `method`/`source`/`source_country`/`biller_category`
are open strings.

### 1.4 Response schema (PS §8)

```json
{
  "decision": "APPROVE" | "HOLD" | "DECLINE" | "ACK",
  "reason_codes": ["..."],
  "matched_rules": ["R-..."],
  "actions": [{"type":"FREEZE","account_id":"A-..."}],
  "balance_after": 65000,
  "facts": {"f.mins_since_sim_swap": 15},
  "explanation": "..."
}
```

- `decision`: APPROVE/HOLD/DECLINE for money-out; **APPROVE for money coming in**; ACK for everything else.
- `reason_codes`: from matched rules, or one system code from the pipeline. **Order matters.**
  `["NONE"]` when nothing to report.
- `matched_rules`: rule ids **in evaluation order**. `[]` if no rule matched or rules not evaluated.
- `actions`: `[]` or one FREEZE action.
- `balance_after`: available balance of `account_id` after this event. **Money events only**; omit or null otherwise.
- `facts`: the facts the live rules read (see below).
- `explanation`: required on every money event, human-readable, **not scored**.

Non-money events always get exactly:
`{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}` (PS §8.2).

`facts` (PS §8.2) — the load-bearing rule:

> "Every response that reached the rule engine carries the value of every feature and every built-in
> fact that an enabled rule of the live ruleset reads, computed for this event, with null for a
> missing value. Do not echo `event.*` fields, disabled rules' facts, or features no rule reads.
> Names that are not in the keyword table are not graded: echo them as null or leave them out.
> Each value is graded separately. Responses that did not reach the rule engine may omit facts or
> send `{}`."

⇒ `facts` keys = the set of fact keywords read by **enabled** rules of the **currently live**
ruleset (union over all enabled rules), values = computed value or `null`.
`event.*` fields are **never** included in `facts` (they are read by rules but are not "features and
built-in facts"). This is confirmed by Night 0 seq 6: `facts` contains only
`f.mins_since_sim_swap`, `counterparty.is_new`, `f.out_count_10m`, `f.failed_logins_45m` — even
though R-ATO-02 reads `event.amount`. Since R-ATO-02 was **replaced** by R-2 (RULES_UPDATE at seq 5),
the live ruleset at seq 6 is R-2, whose enabled rules read exactly those four + `event.amount`.

> Note: R-ATO-02 in R-2 *does* read `event.amount` (inside the `any`). `event.amount` is not in
> `facts` in the expected Night 0 body → confirms `event.*` is excluded from `facts`.

### 1.5 Reason codes (PS §8.3)

Fraud families (used by rules): `ACCOUNT_TAKEOVER`, `MULE_ACTIVITY`, `SOCIAL_ENGINEERING_SCAM`,
`CARD_TESTING`, `DORMANT_REACTIVATION`, `NONE`.
System codes (pipeline only): `ACCOUNT_FROZEN`, `INSUFFICIENT_FUNDS`, `HOLD_CAPACITY_EXCEEDED`.

### 1.6 Error responses (PS §8.4)

Body is `{"error":"<CODE>"}`. **Status and code are both graded.**

| Status | Code | When |
|---|---|---|
| 400 | `MALFORMED_JSON` | body not valid JSON, or not a JSON object |
| 400 | `MISSING_FIELD` | a required field is absent, or present with the value null |
| 400 | `INVALID_FIELD` | wrong type or impossible value: non-integer or non-positive amount, unknown rail, malformed timestamp, etc. |
| 400 | `UNKNOWN_TYPE` | `type` is not one of the event types |
| 400 | `UNKNOWN_SESSION` | the `session_id` has had no SESSION_START |
| 400 | `UNKNOWN_ACCOUNT` | a money event's `account_id`, or the `counterparty.account_id` of an INTERNAL transfer, is not in `config.accounts` |
| 409 | `PAYLOAD_MISMATCH` | a seq you already have arrives with a different payload |
| 409 | `STALE_SEQ` | an event arrives after the night has already moved past its seq without it |
| 422 | `COMPILATION_FAILED` | could not turn the English of a valid SESSION_START or RULES_UPDATE into rules (RL §1.8). "Never the Expected answer." |

> "Each invalid test event has exactly one problem. An invalid event (400) changes no state, is not
> stored, and does not take its seq's turn: the grader later sends a valid event with that seq, or
> never does. A 422 is different: it does take its seq's turn." (PS §8.4)

### 1.7 Compiled-rule representation (RL §1.1)

```
compiled rule { id, when: condition, then: {decision, reason, freeze}, stop: boolean }
condition { fact, op, value } | { all: [condition] } | { any: [condition] } | { not: condition }
```

Only `version`, `default`, and each rule's `id`, `priority`, `enabled` arrive as JSON; the condition,
outcome and stop flag arrive as English text. "There are no feature declarations. Every feature of
the contest is a keyword of the table, and a rule reads it by that keyword like any other fact."

`priority`: **lower is evaluated first**; ties broken by `id` in ascending code-point order.
`enabled: false` → the rule is skipped completely (and its facts are excluded from `facts`).

---

## 2. Decision pipeline (PS §10.2) — exact order

"Every valid, new money event goes through these steps in this order. The first step that produces a
response ends the pipeline, **except that steps 5–7 always follow step 4**."

| Step | Name | Reads | Writes / produces |
|---|---|---|---|
| 1 | Money coming in | event type ∈ {SALARY_CREDIT, REMITTANCE_IN} | credit amount; respond APPROVE, `["NONE"]`, `matched_rules: []`, `actions: []`, `balance_after` = new balance. **No rules.** |
| 2 | Frozen account | `account_id` is frozen | DECLINE, `["ACCOUNT_FROZEN"]`, `matched_rules: []`, `actions: []` |
| 3 | Funds | available balance < amount | DECLINE, `["INSUFFICIENT_FUNDS"]`, `matched_rules: []`, `actions: []` |
| 4 | Rule engine | live ruleset + event + history | decision/reason/matched_rules/facts (default APPROVE/NONE if nothing matched) |
| 5 | Hold capacity | decision is HOLD **and** this hour's capacity is used up | decision becomes APPROVE, `reason_codes` becomes `["HOLD_CAPACITY_EXCEEDED"]`; **`matched_rules` does not change** |
| 6 | Freeze | final decision DECLINE **and** any matched DECLINE rule has `freeze: true` | `actions = [{"type":"FREEZE","account_id":<account_id>}]` and the account is frozen; else `actions = []` |
| 7 | Apply and store | — | apply the money effect, set `balance_after`, store the response under its seq |

"Responses from steps 2 and 3 have `matched_rules: []` and `actions: []` and are stored like any
other response." "Non-money events skip all of these steps."

Money mechanics (PS §10.1):

- Available balance = what is left after every approved debit, every reserved hold and every credit so far.
- APPROVE on a money-out event debits the amount. HOLD **reserves** it (lowers available balance
  until an analyst decides). DECLINE changes nothing.
- Money coming in is **always** credited, even into a frozen account.
- An approved INTERNAL transfer credits the receiving A- account immediately. A held one credits it
  only if an analyst later says LEGIT.

HOLD and analyst capacity (PS §10.3):

- "The analysts can take at most `hold_capacity_per_hour` holds in each hour, **by the Dhaka clock**,
  in which the held events happened. Only final HOLDs use capacity; a HOLD turned into APPROVE at
  step 5 does not. Capacity never comes back during that hour, not even when an analyst resolves a hold."

Analyst verdicts (PS §10.4):

- An ANALYST_VERDICT names an earlier event by `ref_seq`.
- If the stored decision for that event was HOLD and the hold is still open:
  - **FRAUD** → the reserved amount returns to the sender (released).
  - **LEGIT** → the reservation becomes a final debit (captured); on an INTERNAL transfer it also
    credits the receiving account.
- "In every other case the verdict has no money effect: the event was not a HOLD, was already
  resolved, was never processed, was given up, is still in the future, or is not a money event."
- "A FRAUD verdict on a TRANSFER also tells you that its payee (`counterparty.account_id`) is a
  fraudster, **whatever you decided about that transfer**. From then on, `counterparty.confirmed_fraud`
  is true for every transfer to that payee. A repeated verdict changes nothing more."

FREEZE (PS §10.5):

- Every later money-out event from a frozen account is declined at step 2. Money coming in is not
  affected. A freeze lasts for the rest of the night and cannot be undone.

---

## 3. Keyword table (RL §2) — full structured list

### 3.1 Event types (RL §2 "Event types")
LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN,
BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT.

### 3.2 Event fields (`event.<path>`) — RL §2 "Event fields"
`event.type`, `event.amount`, `event.account_id`, `event.customer.id`, `event.customer.segment`,
`event.customer.age_band`, `event.customer.account_age_days`, `event.customer.last_active_days`,
`event.customer.avg_monthly_out`, `event.customer.home_geo`, `event.geo`, `event.device_id`,
`event.rail`, `event.memo`, `event.counterparty.account_id`, `event.counterparty.bank`,
`event.counterparty.name`, `event.counterparty.first_seen`, `event.agent_id`, `event.card_id`,
`event.merchant.id`, `event.merchant.category`, `event.merchant.country`, `event.entry_mode`,
`event.biller_category`, `event.source`, `event.source_country`, `event.success`,
`event.old_device_id`, `event.new_device_id`, `event.method`, `event.beneficiary.account_id`,
`event.beneficiary.bank`, `event.beneficiary.name`, `event.ref_seq`, `event.verdict`.

Rule: a path absent from this event, or whose value is null, is **missing**. An empty string `""` is
present. Array elements cannot be addressed. (RL §1.5)

### 3.3 Built-in facts — RL §1.5 / §2

| keyword | type | applies to | value |
|---|---|---|---|
| `account.balance` | integer | money-out events only | what the customer could still spend from `account_id` just before this event |
| `txn.hour` | integer | money-out events only | the hour a Dhaka clock showed when the event happened, 0–23 |
| `txn.geo_is_home` | boolean | money-out events that carry a `geo`; **missing** on the others | `geo` is exactly `customer.home_geo` |
| `txn.amount_pct_of_monthly_avg` | integer | money-out events only | `floor(amount * 100 / max(1, avg_monthly_out))` |
| `counterparty.is_new` | boolean | TRANSFER only | `first_seen is null` |
| `counterparty.first_seen_days` | integer | TRANSFER only | how many days ago, counted on a **calendar in Dhaka**, the customer first paid this payee. Missing if `first_seen` is null |
| `counterparty.confirmed_fraud` | boolean | TRANSFER only | analysts confirmed this payee as a fraudster (FRAUD verdict on an earlier transfer to it) |
| `counterparty.mins_since_beneficiary_add` | integer | TRANSFER only | full minutes passed since this customer last added this payee as a beneficiary (`beneficiary.account_id == counterparty.account_id`). Missing if never |

### 3.4 Features (`f.<name>`) — RL §2 "Features"

Legend: **Key** = matching key; **Self** = "the current event also counts if it qualifies";
**Window** = minutes before this event, both ends included; **Hist** = the qualifying earlier event types.

| keyword | type | window | key | hist types | Self | notes |
|---|---|---|---|---|---|---|
| `f.agents_90m` | integer | 90 | account_id | MFS_CASHOUT | **yes** | number of **different** `event.agent_id` values among qualifying events; 0 if none |
| `f.bills_20m` | integer | 20 | account_id | BILL_PAY | no | 0 if none |
| `f.card_30m` | integer | 30 | card_id | CARD_TXN | no | 0 if none |
| `f.card_cnt_5m` | integer | 5 | card_id | CARD_TXN | no | 0 if none |
| `f.card_count_10m` | integer | 10 | card_id | CARD_TXN | no | 0 if none |
| `f.card_max_120m` | integer | 120 | card_id | CARD_TXN | **yes** | largest `event.amount`; **missing** if none |
| `f.card_max_30m` | integer | 30 | card_id | CARD_TXN | no | largest `event.amount`; **missing** if none |
| `f.card_txn_15m` | integer | 15 | card_id | CARD_TXN | no | 0 if none |
| `f.cash_count_60m` | integer | 60 | **customer.id** | MFS_CASHOUT | no | 0 if none |
| `f.cash_max_45m` | integer | 45 | account_id | MFS_CASHOUT | no | largest `event.amount`; **missing** if none |
| `f.cashouts_10m` | integer | 10 | account_id | MFS_CASHOUT | no | 0 if none |
| `f.cp_senders_30m` | integer | 30 | counterparty.account_id | TRANSFER | **yes** | number of **different** `event.account_id` values among qualifying transfers; 0 if none |
| `f.cust_amt_60m` | integer | 60 | customer.id | TRANSFER, LOGIN | no | **sum** of `event.amount`; events without `event.amount` skipped; 0 if none |
| `f.dev_big_60m` | integer | 60 | device_id | TRANSFER, MFS_CASHOUT | no | count of earlier events whose `event.amount >= 10000`; 0 if none |
| `f.dev_fail_30m` | integer | 30 | device_id | LOGIN with `event.success == false` | no | 0 if none |
| `f.dev_people_60m` | integer | 60 | device_id | LOGIN, TRANSFER | no | number of **different** `event.customer.id`; 0 if none |
| `f.devices_60m` | integer | 60 | customer.id | LOGIN | no | number of **different** `event.device_id`; 0 if none |
| `f.failed_25m` | integer | 25 | customer.id | LOGIN with `event.success == false` | no | 0 if none |
| `f.failed_logins_{N}m` | integer | N ∈ {20,30,45,60} | customer.id | LOGIN with `event.success == false` | no | 0 if none |
| `f.last_memo` | string | — | account_id | TRANSFER | no | `event.memo` of the **latest** earlier transfer of the account. Missing if none, or if that event has no memo |
| `f.last_out_memo` | string | — | account_id | TRANSFER, MFS_CASHOUT | no | `event.memo` of the latest earlier transfer or cash-out. Missing if none/no memo |
| `f.last_reset_method` | string | — | customer.id | PASSWORD_RESET | no | `event.method` of the latest earlier password reset. Missing if none/no method |
| `f.mins_since_device_change` | integer | — | customer.id | DEVICE_CHANGE | no | whole minutes, floored, from the latest earlier device change. Missing if none |
| `f.mins_since_fail` | integer | — | customer.id | LOGIN with `success == false` | no | whole minutes, floored. Missing if none |
| `f.mins_since_login` | integer | — | customer.id | LOGIN with `success == true` | no | whole minutes, floored. Missing if none |
| `f.mins_since_out` | integer | — | account_id | TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY | no | whole minutes, floored. Missing if none |
| `f.mins_since_reset` | integer | — | customer.id | PASSWORD_RESET | no | whole minutes, floored. Missing if none |
| `f.mins_since_sim_swap` | integer | — | customer.id | SIM_SWAP | no | whole minutes, floored. Missing if none |
| `f.new_device` | string | — | customer.id | DEVICE_CHANGE | no | `event.new_device_id` of the latest earlier device change. Missing if none/no field |
| `f.out_cnt_60m` | integer | 60 | account_id | TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY | no | 0 if none |
| `f.out_count_{N}m` | integer | N ∈ {10,15,20,25,30} | account_id | TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY | no | 0 if none |
| `f.out_new_sum_90m` | integer | 90 | account_id | TRANSFER | no | **sum** of `event.amount` over earlier transfers whose `event.counterparty.first_seen` is missing or null; 0 if none |
| `f.out_sum_30m_inc` | integer | 30 | account_id | TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY | **yes** | **sum** of `event.amount`; 0 if none |
| `f.out_sum_{N}m` | integer | N ∈ {15,30,60,90} | account_id | TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY | no | **sum** of `event.amount`; 0 if none |
| `f.payers_60m` | integer | 60 | counterparty.account_id | TRANSFER | no | number of **different** `event.account_id`; 0 if none |
| `f.senders_15m` | integer | 15 | counterparty.account_id | TRANSFER | **yes** | number of **different** `event.account_id`; 0 if none |
| `f.senders_to_cp_60m` | integer | 60 | counterparty.account_id | TRANSFER | **yes** | number of **different** `event.account_id`; 0 if none |
| `f.small_card_10m` | integer | 10 | card_id | CARD_TXN with `event.amount <= 100` | no | 0 if none |
| `f.tr_max_60m` | integer | 60 | account_id | TRANSFER | no | largest `event.amount`; **missing** if none |

**Self-counting list (verify against table):** `f.agents_90m`, `f.card_max_120m`, `f.cp_senders_30m`,
`f.out_sum_30m_inc`, `f.senders_15m`, `f.senders_to_cp_60m`. — exactly the six the table marks
"The current event also counts if it qualifies." ✔

### 3.5 Feature computation rules (RL §1.6)

1. "History is every valid, non-duplicate event already processed in this night, in seq order,
   whatever decision it got. Events you never processed (lost, invalid, duplicates) are not in it."
2. "A feature sees everything that already happened tonight, including events from before the
   RULES_UPDATE whose rule first reads it, and whatever ruleset was live when they arrived.
   Decisions you already made never change."
3. "A past event counts only if it has the same value as the current event at the feature's key
   (the same account, customer, card, device or payee account). If the current event has no value
   there, the feature is missing. A past event with no value there never counts."
4. "'In the W minutes before this event (both ends of the window included)' means its ts lies in
   [t − W, t], where t is this event's ts. Minutes 'since' are whole minutes, rounded down."
5. "A rule that mentions something the table does not define … reads a missing fact. Never compute it yourself."
6. "Features are only computed for events that reach the rule engine (step 4 of PS §10.2)."

### 3.6 Operators (RL §1.4)

| op | value type | true when |
|---|---|---|
| `eq`, `neq` | same JSON type as the fact | equal / not equal. Strings compared exactly: case-sensitive, no trimming |
| `gt`, `gte`, `lt`, `lte` | integer | numeric comparison. The fact must be a number |
| `in`, `not_in` | array | fact equals one / none of the elements. Empty array: `in` false, `not_in` true |
| `contains_any` | array of strings | after Unicode NFC normalisation and lower-casing of both sides, the fact contains at least one element as a substring. Empty array → false |
| `is_missing` | ignored | the fact is missing or null |

**Missing-fact semantics (RL §1.4, boxed note):**

> "For every operator except `is_missing`, the leaf is **false** if the fact is missing, null, or of a
> type the operator or value does not accept. **This includes `neq` and `not_in`.** A surrounding
> `not` then turns that false into true, and that is intended."

Type strictness: JSON has strings, numbers and booleans; **booleans are not numbers**. So
`{"fact":"counterparty.is_new","op":"eq","value":1}` never matches. In `in`/`not_in`, an element of
a different type never equals the fact. `contains_any` on a non-string fact is false; an empty-string
element matches any present string. Every number in a ruleset and every numeric fact is a whole
number and may exceed 32 bits (⇒ use BigInt-safe integer arithmetic, i.e. JS `number` is fine up to
2^53; amounts are small, but `txn.amount_pct_of_monthly_avg` uses `floor`).

### 3.7 Outcome words (RL §2 "Outcome words")

| keyword | said as |
|---|---|
| APPROVE | "approve" |
| HOLD | "hold" |
| DECLINE | "decline" |
| ACCOUNT_TAKEOVER | "account takeover" |
| MULE_ACTIVITY | "mule activity" |
| SOCIAL_ENGINEERING_SCAM | "social engineering scam" |
| CARD_TESTING | "card testing" |
| DORMANT_REACTIVATION | "dormant reactivation" |
| NONE | "no fraud reason" |
| freeze | "freeze the account" |
| stop | "don't check any further rules" |
| continue | "keep checking the rest" |

---

## 4. Phrasing conventions (RL §1.7) → operator mapping

| Convention | How it is said | Maps to |
|---|---|---|
| Names | never a code name; named by meaning, exactly one keyword fits | keyword table lookup by meaning phrase |
| Numbers | in digits, exactly as in the rule (50000, 60, -5). Never spelled out, rounded, abbreviated or with separators. "Taka" or "minutes" may follow | numeric literal |
| Open text values | in **double quotes**, exactly, with case, spacing and Bangla kept: `"Cash"`, `"GROCERY"` | string literal |
| Published enum values | plain words fitting exactly one value ("sent by RTGS", "elderly customers", "aged 60 or more" → `60+`) | canonical enum string |
| Types | booleans true/false; null is null; type named when different ("the number 1", "the string \"7000\"") | typed literal |
| `gte` | "X or more", "at least X", "at least" + N | `gte` |
| `lte` | "X or less", "no more than X", "at most X" | `lte` |
| `gt` | "more than X" | `gt` |
| `lt` | "less than X" | `lt` |
| `neq` | "is not equal to", "is something other than" | `neq` |
| `not` | "it is not the case that …", said **once over the whole group** it covers | `not` |
| `is_missing` | "is missing or null" | `is_missing` |
| — | "unless" is **never** used | — |
| `in` | "is one of", list of elements in order; also a list of one element | `in` |
| `not_in` | "is none of", "is none of these: …" | `not_in` |
| `contains_any` | "contains any of these, ignoring case: …" | `contains_any` |
| empty list/group | "one of an empty list of values, which is never true", "all of an empty list of conditions are met, which is always true" | `in []` → false; `all []` → true |
| Grouping | never a bare "A and B or C". Nested all/any said as "both … and …", "either … or …", "all of these: …", "any one of these: …", or a spoken list ("three things: …") | `all` / `any` |
| Nothing extra | every part of the condition is said, and nothing else | — |
| Outcome | always said completely, once: decision word + reason + optional freeze + always a stop/continue word | — |

Outcome words are fixed: "approve it" / "hold it (for the analysts)" / "decline it"; reason
"as an account takeover" etc. or "with no fraud reason"; freeze "and freeze the account" (only on
DECLINE rules; not said ⇒ `freeze: false`); stop "and don't check any further rules" / continue
"and keep checking the rest" (**always** said). "The words 'stop', 'block', 'reject', 'flag' and
'allow' are never used for an outcome."

### 4.1 Outcome resolution when several rules match

Not explicitly stated as a separate rule in the spec. Derived from the parts that are stated:

- Rules are evaluated in `priority` order (lower first), ties by `id` ascending code-point (RL §1.2).
- `matched_rules` = "Rule ids **in evaluation order**" (PS §8.2) ⇒ all matching rules, in evaluation
  order, are reported (not just the winner).
- A rule with `stop: true` that matches ends evaluation ⇒ no later rule is evaluated, hence only
  matched rules up to and including the stopping rule appear.
- The **decision** is taken from the first matching rule in evaluation order. Rationale: RL §1.7
  says "A stop rule that does not match has no effect" — implying a matching stop rule *does* have
  effect (i.e. it determines the outcome). And PS §10.2 step 6 says "any matched DECLINE rule has
  `freeze: true`", i.e. the freeze flag is taken from any matched rule, not only the winner.
- The **reason code** comes from the first matching rule that carries a reason. A rule with
  `reason: NONE` still yields `["NONE"]`.
- `then.freeze` only exists on DECLINE rules, so a matching APPROVE/HOLD rule never freezes.
- The default `{decision, reason}` is used when no rule matches.

Night 0 cross-check: at seq 6 the live ruleset is R-2. R-ATO-02 (priority 10) does **not** match
(amount 15000 < 50000 and `f.out_count_10m` = 0). R-ATO-03 (priority 20) **does** match ⇒ HOLD,
ACCOUNT_TAKEOVER, `matched_rules: ["R-ATO-03"]`, `actions: []`. ✔ Consistent with "first matching
rule wins" (there is only one match here, so the cross-check does not discriminate; see AMBIGUITIES).

---

## 5. AMBIGUITIES — interpretation chosen and why

### A1. Which facts go into `facts`
**Interpretation:** `facts` contains exactly the **non-`event.*`** keywords read by **enabled** rules of
the **currently live** ruleset — union across all enabled rules, regardless of whether the rule
matched. Value = computed value, or `null` when missing.
**Why:** PS §8.2 says "the value of every feature and every built-in fact that an enabled rule of the
live ruleset reads" and "Do not echo `event.*` fields, disabled rules' facts, or features no rule
reads". Night 0 seq 6 confirms: live R-2's enabled rules read `f.mins_since_sim_swap`,
`counterparty.is_new`, `f.out_count_10m`, `f.failed_logins_45m`, `event.amount` — and the expected
`facts` has exactly the four non-`event.*` ones. ✔

### A2. Does a rule's `when` tree that reads an *undefined* fact still contribute to `facts`?
**Interpretation:** an undefined keyword contributes **nothing** to `facts` (it is "not in the keyword
table" ⇒ "not graded: echo them as null or leave them out"), but the leaf evaluates as missing.
**Why:** PS §8.2 explicitly says names not in the keyword table are not graded. RL §1.6 item 5 says a
rule that mentions something undefined "reads a missing fact".

### A3. `facts` on a response that did not reach the rule engine
**Interpretation:** steps 1–3 (money-in, frozen, insufficient funds) return `facts: {}` (or omit).
**Why:** PS §8.2: "Responses that did not reach the rule engine may omit facts or send `{}`." The
reference body for step 1/2/3 has no `facts` key. Night 0 has no example of steps 2/3, but the
§8.2 wording allows `{}`. We emit `{}` (an empty object is explicitly permitted).

Hmm — "may omit facts or send {}" ⇒ both acceptable. We send `{}`.

### A4. Does `facts` include keywords read only by a rule whose condition was never *reached* (short-circuit)?
**Interpretation:** yes — `facts` is a static property of the live ruleset (union of keywords read by
all enabled rules), not of the evaluation path.
**Why:** PS §8.2 says "an enabled rule of the live ruleset reads" — a property of the ruleset, not of
execution. Night 0 seq 6 confirms: R-ATO-02 (priority 10) did **not** match, yet
`f.mins_since_sim_swap` and `counterparty.is_new` and `f.out_count_10m` — which only R-ATO-02 reads
— are still present in `facts`. ✔ **This is strong evidence**: R-ATO-02 reads them, R-ATO-03 does
not; all three appear. So the union is over enabled rules, independent of matching. ✔✔

### A5. `facts` for a rule that is disabled
**Interpretation:** excluded entirely.
**Why:** PS §8.2: "Do not echo … disabled rules' facts."

### A6. Which rules are "the live ruleset" for a given event?
**Interpretation:** the ruleset from SESSION_START, replaced by each RULES_UPDATE that has been
processed **with a lower seq** than the event. A RULES_UPDATE at seq S applies to events with
seq > S.
**Why:** PS §7.3: "RULES_UPDATE rules: a complete new ruleset, in English, **for the events that
follow it**." RL §1: "The ruleset in force for an event is the one from SESSION_START or from the
latest RULES_UPDATE before it." Night 0: R-2 at seq 5 governs seq 6 (and seq 7). ✔

### A7. Feature history: which events enter it?
**Interpretation:** every **valid, non-duplicate** event that was *processed* (i.e. actually run
through the pipeline) enters the history, **whatever decision it got** — including DECLINE and
HOLD. Invalid (400) events never enter. Duplicates never enter twice. SESSION_START / SESSION_END /
RULES_UPDATE / ANALYST_VERDICT **do** enter the history as events (they are valid processed events);
whether they qualify for a feature depends on the feature's event-type filter (e.g. `f.out_count_10m`
only counts TRANSFER/MFS_CASHOUT/CARD_TXN/BILL_PAY).
**Why:** RL §1.6 item 1: "History is every valid, non-duplicate event already processed in this
night, in seq order, whatever decision it got. Events you never processed (lost, invalid,
duplicates) are not in it." "Lost" = events whose seq was skipped and never arrived, or arrived late
after the night moved past them. INVALID_FIELD/400 events "change no state, are not stored" ⇒ not in
history.

**Sub-decision (A7a): does the current event enter history before its own features are computed?**
The current event is *not* "earlier", so it is excluded by the "earlier" wording; only the six
self-counting features include it, and they do so explicitly ("the current event also counts if it
qualifies"). We therefore compute features against history **excluding the current event**, and add
the current event to history *after* the decision is applied.

**Sub-decision (A7b): a late event that arrives after its seq was skipped.**
RL §1.6 item 1 excludes "events you never processed (lost …)". A late event whose seq was skipped
cannot be processed (the night has moved past it) ⇒ it does not enter history and does not affect
balances. It is answered with 409 STALE_SEQ (see A11).

**Sub-decision (A7c: history ordering).** History is kept in seq order. A "latest earlier event"
feature (`f.last_memo`, `f.mins_since_sim_swap`, …) uses the greatest seq among qualifying earlier
events. Because seq is strictly increasing in ts (PS §7.2: "ts … Strictly increasing with seq"),
greatest seq = latest ts.

### A8. `f.mins_since_*` — floored minutes from which anchor?
**Interpretation:** `floor((t_now − t_event) / 60000)` where `t_event` is the ts of the latest
qualifying earlier event, `t_now` is the current event's ts. Whole minutes, rounded down.
**Why:** RL §1.6 item 4 "Minutes 'since' are whole minutes, rounded down." Night 0 seq 6:
SIM_SWAP ts 23:05:00, transfer ts 23:20:00 ⇒ 15 min ⇒ `f.mins_since_sim_swap = 15`. ✔

### A9. `f.failed_logins_45m` in Night 0 = 2 — check the window and the key
Failed logins: seq 2 (ts 22:40:00) and seq 3 (ts 23:03:00). Transfer at ts 23:20:00. Window
[23:20 − 45min, 23:20] = [22:35:00, 23:20:00]. Both 22:40:00 and 23:03:00 fall inside ⇒ 2. ✔
Note seq 2 is 40 min before, seq 3 is 17 min before. Both `success: false`. ✔
Also confirms the key is `customer.id` (both are C-113) and that failed logins count **per customer**,
not per device (both are D-ff02 too, so it does not discriminate — but the table says customer.id).

### A10. `f.out_count_10m` = 0 in Night 0 — window check
The transfer (seq 6, ts 23:20:00) is the only money-out event. Window [23:10, 23:20] contains only
itself, and the current event does not count ⇒ 0. ✔ Confirms "the current event does not count" and
that the window is inclusive of `t` but the current event is excluded by the "earlier" rule.

### A11. Ordering, gaps, staleness
**Interpretation:**
- Processing is strictly in `seq` order. The next seq to process is `lastProcessedSeq + 1`.
- An event with `seq > next` is **buffered** (not answered yet) until either the missing seq arrives
  or the gap timeout expires.
- **Gap timeout:** `config.gap_timeout_ms` (1500 ms) measured from the arrival of the first buffered
  event that revealed the gap. On expiry the missing seq is **skipped** (marked as given up) and
  processing resumes with the next available seq. This follows PS §6.2 ("A late copy of a dropped
  event arrives at least 4 s after its slot was given up") and PS §10.4 ("was given up" is listed as
  a case where a verdict has no money effect).
- A buffered event is answered only when it is actually processed (its response is returned then).
  PS §5.1's 8-second limit therefore requires the gap timeout to be < 8 s: 1500 ms ≪ 8 s. ✔
- **STALE_SEQ (409):** an event whose seq was **skipped** (given up) or whose seq is **less than** the
  next seq to process (already processed or skipped) ⇒ 409 STALE_SEQ. Note PS §8.4 wording: "An
  event arrives after the night has already moved past its seq without it."
- **PAYLOAD_MISMATCH (409):** a seq we already have (processed, buffered, or skipped) arrives with a
  different payload.

**Duplicate handling:** a seq already processed with an **identical payload** ⇒ replay the stored
response exactly (same status and body), even if the rules have changed since (PS §6). A seq
currently buffered with an identical payload ⇒ wait for it to be processed and replay its response.
A duplicate of a seq that was **skipped** ⇒ the seq is not in our store, so we cannot replay a
response; PS §8.4 lists "was given up" as a verdict-no-effect case, implying skipped events are not
processed. For a late copy of a dropped event, PS §6.2 says it "arrives at least 4 s after its slot
was given up" — the natural reading is that it is **too late** ⇒ 409 STALE_SEQ. We implement that and
record it as a risk (see A11b).

**A11b (risk):** it is possible the grader expects a late copy of a dropped event to be *processed*
on arrival (late-but-accept). The spec's STALE_SEQ definition ("after the night has already moved
past its seq without it") supports rejecting it. We choose **reject with 409 STALE_SEQ** because
PS §8.4 defines that exact error for this situation, and because PS §10.4's "was given up" phrasing
implies dropped events are not recovered. *Documented as a known risk.*

### A12. "Identical payload" — canonical comparison
**Interpretation:** compare the event payload by **canonical JSON** (recursive key-sorted, value-
equal, ignoring key order; arrays compared positionally), excluding nothing. `received_at` **is
included** in the comparison because it is part of the envelope the grader sends ("same seq, same
payload", PS §6). `seq` and `session_id` are trivially equal.
**Why:** PS §6: "The same event may reach you more than once (same seq, same payload)."
A duplicate delivery of the same event would carry the same `received_at`. A *different* event at the
same seq (e.g. the grader re-using a seq for a corrected event) would differ.

**A12b (risk):** if the grader's duplicate delivery carries a *different* `received_at` (because it
re-stamped on resend), then including `received_at` would wrongly produce PAYLOAD_MISMATCH. PS §6.2
says "A late copy of a dropped event arrives at least 4 s after its slot was given up" — a *late copy*
of a *dropped* event, i.e. a copy of an event we never processed. For an event we *did* process, the
grader replays "the same event … (same seq, same payload)". The phrase "same payload" most directly
means the same event body. `received_at` is part of the body the grader sends. We include it, but we
**also** compare the *semantic* event payload (all fields except `received_at`) as a fallback:
if the semantic payload matches but `received_at` differs, we treat it as a **duplicate** and replay
the cached response (safer: PAYLOAD_MISMATCH would be wrong for a re-stamped resend, and a false
duplicate would be wrong only if the grader deliberately re-used a seq with a different `received_at`
only — very unlikely). *Documented as a known risk; this is the pragmatic choice.*

Decision: **duplicate iff the canonical JSON of the event with `received_at` removed is equal.**
Then a differing `received_at` with identical semantics → duplicate (replay). A differing semantic
payload → PAYLOAD_MISMATCH.

### A13. `UNKNOWN_SESSION` vs. `UNKNOWN_TYPE` ordering of validation
**Interpretation:** validation order is (1) body is a JSON object → MALFORMED_JSON; (2) envelope
required fields present and non-null → MISSING_FIELD; (3) `type` known → UNKNOWN_TYPE; (4) `seq`
valid integer → INVALID_FIELD; (5) session known → UNKNOWN_SESSION; (6) per-type required fields
present → MISSING_FIELD; (7) field types/enums/values → INVALID_FIELD; (8) account known →
UNKNOWN_ACCOUNT.
**Why:** PS §8.4 "Each invalid test event has exactly one problem", so the grader never sends an
event with two problems; the order therefore only matters for our own robustness. However
UNKNOWN_SESSION must be checked before per-type fields because a session-unknown event has no
config.accounts. Order chosen so that the most specific/structural errors come first.

**A13b:** `SESSION_START` is the only event that may arrive without a known session. Its `seq` must be
1 per PS §6 ("seq = 1 is always SESSION_START"). We do **not** reject a SESSION_START with seq ≠ 1
(the spec does not list that as an error); we treat any SESSION_START as the session opener.

### A14. `MISSING_FIELD` vs `INVALID_FIELD` for `counterparty.first_seen: null`
**Interpretation:** `first_seen` is required **as a key** but its value may be `null` (PS §7.6: "The
key itself is required."). `null` here is a legitimate value, not a missing field.
**Why:** PS §7.6 explicit. Similarly `memo` may be absent **or** null (PS §7.3 "except memo, which
may be absent or null") — so memo is never a missing-field error.

### A15. `MISSING_FIELD` when a required field is "present with the value null"
**Interpretation:** any required field (other than `memo`, and `counterparty.first_seen`) that is
present with value `null` ⇒ MISSING_FIELD.
**Why:** PS §8.4: "A required field is absent, or present with the value null."

### A16. `UNKNOWN_ACCOUNT` scope
**Interpretation:** checked for money events only (`account_id` present on money events) and, for a
TRANSFER with `rail == "INTERNAL"`, also for `counterparty.account_id`. An INTERNAL transfer's
counterparty must be an A- account of the night. `counterparty.account_id` starting with `X-` is an
external bank and is fine on NPSB/BEFTN/RTGS.
**Why:** PS §8.4 exact wording: "A money event's account_id, or the counterparty.account_id of an
INTERNAL transfer, is not in config.accounts."

### A17. Does `INVALID_FIELD` cover a bad `seq` (non-integer / ≤ 0)?
**Interpretation:** yes — `seq` must be an integer ≥ 1. `ts`/`received_at` must match
`YYYY-MM-DDTHH:MM:SS+06:00` and be a valid instant. `amount` must be an integer > 0.
**Why:** PS §7.4 "amount integer — Positive whole Taka"; PS §8.4 "INVALID_FIELD … non-integer or
non-positive amount, unknown rail, a malformed timestamp, and so on."

**A17b:** `ts` must be parseable and `received_at` must be parseable. We do **not** enforce
`received_at >= ts` (the spec says the grader guarantees it; enforcing could cause false errors).

### A18. Does an invalid event take its seq's turn?
**Interpretation:** no — a 400 event changes no state, is not stored, and does **not** take its seq's
turn. The next seq to process is unaffected. A later valid event with the same seq is processed
normally.
**Why:** PS §8.4 exact wording. A 422 (COMPILATION_FAILED) **does** take its seq's turn.

### A19. `HOLD` capacity accounting — which hour?
**Interpretation:** the Dhaka hour of the **held event's** ts (i.e. the event being decided now),
`floor(hour(ts))` in UTC+6. Each (session, hour) has a counter; when a final HOLD is produced, the
counter increments; if the counter is already at `hold_capacity_per_hour` (i.e. this HOLD would be
the (N+1)-th), the HOLD is converted to APPROVE with `["HOLD_CAPACITY_EXCEEDED"]`.
**Why:** PS §10.3: "at most hold_capacity_per_hour holds in each hour, by the Dhaka clock, **in which
the held events happened**. Only final HOLDs use capacity; a HOLD turned into APPROVE at step 5 does
not. Capacity never comes back during that hour, not even when an analyst resolves a hold."
⇒ The counter counts *final HOLDs* per hour; a converted HOLD does not consume capacity; resolving a
hold does not free capacity.

**A19b:** Does a HOLD that is later resolved (FRAUD → released) still count as having used capacity?
Yes — "Capacity never comes back during that hour, not even when an analyst resolves a hold." ✔

### A20. Order of `reason_codes` when a HOLD is converted to APPROVE
**Interpretation:** `reason_codes` becomes exactly `["HOLD_CAPACITY_EXCEEDED"]` — the rule's reason is
**replaced**, not appended. `matched_rules` keeps the rule that produced the HOLD.
**Why:** PS §10.2 step 5: "the decision becomes APPROVE and reason_codes becomes
["HOLD_CAPACITY_EXCEEDED"]. matched_rules does not change." The explicit mention that
`matched_rules` does not change implies `reason_codes` *does* change (replaced).

### A21. `actions` for a HOLD or APPROVE → `[]`
Yes. Only a final DECLINE with a matched DECLINE rule having `freeze: true` yields a FREEZE action.
**Why:** PS §10.2 step 6.

### A22. Step 2 (frozen) comes *before* step 3 (insufficient funds) and before the rule engine
So a frozen account's money-out is `DECLINE / ["ACCOUNT_FROZEN"]` even if the rules would have
approved it, and even if funds are insufficient.
**Why:** PS §10.2 order is explicit.

### A23. Money-in on a frozen account
**Interpretation:** credited and APPROVE (`["NONE"]`), no rules, `balance_after` = new balance.
**Why:** PS §10.1 "Money coming in is always credited, even into a frozen account"; step 1 precedes
step 2.

### A24. `balance_after` for DECLINE
**Interpretation:** the unchanged available balance (the account's available balance after the
event, which for a DECLINE equals the balance before). Steps 2 and 3 are "stored like any other
response" and "money events only" for `balance_after` ⇒ a DECLINE still carries `balance_after`.
**Why:** PS §8.2 "balance_after — Available balance of account_id after this event. Money events only".
A DECLINE is a money event and changes nothing, so after == before.

### A25. `explanation` on DECLINE/HOLD/APPROVE money events
**Interpretation:** always present on money events (PS §8.2 "required on every money event"), free
text, **not scored**. We emit a human-readable string mirroring the structure.
Night 0's expected explanation is: `"HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true, f.out_count_10m=0, f.failed_logins_45m=2."`
Since it is explicitly not scored, we emit our own format; but we will match Night 0's shape
closely (it is free insurance in case the grader compares it after all).

### A26. `matched_rules` order
**Interpretation:** evaluation order = ascending `priority`, ties by `id` ascending code-point.
**Why:** PS §8.2 "Rule ids in evaluation order"; RL §1.2 "priority — Lower is evaluated first. Ties
are broken by id in ascending code-point order."

### A27. When several rules match without any `stop`
**Interpretation:** evaluate all enabled rules in evaluation order; `matched_rules` = all that
matched, in evaluation order; the **decision** and **reason** come from the **first** matching rule.
`freeze` = true if **any** matched DECLINE rule has `freeze: true`.
**Why:** PS §10.2 step 6 says "any matched DECLINE rule has 'freeze': true". For the winner, RL §1.7
implies a matching rule determines the outcome. *Recorded as an ambiguity:* an alternative reading is
"the most severe decision wins (DECLINE > HOLD > APPROVE)". The spec never states a severity order,
so first-match-wins (i.e. priority order decides) is the reading with actual textual support.
*Risk noted.*

**A27b:** If the first matching rule has `reason: NONE` but a later matching rule has a real reason,
we use the first (NONE). Consistent with A27.

### A28. `stop: true` on a rule that does not match
No effect — the rule is simply not matched; evaluation continues.
**Why:** RL §1.7: "A stop rule that does not match has no effect."

### A29. `stop: true` on a matching rule
Evaluation stops there; later rules are not evaluated and not in `matched_rules`.
**Why:** RL §1.7 "If this rule matches, no later rule is evaluated."

### A30. A rule whose decision is APPROVE and does not match → default
If no rule matches, use `default: {decision, reason}` ⇒ decision APPROVE (default rulesets use
APPROVE/NONE), `reason_codes` = `[default.reason]`, `matched_rules` = [].
**Why:** RL §1.2 "default object {decision, reason} used when no rule matches." PS §10.2 step 4.

**A30b:** if a rule matches and its `then.reason` is NONE, `reason_codes` = `["NONE"]`. ✔

### A31. Features are computed only for events that reach the rule engine
**Interpretation:** `facts` (and feature computation) applies only to money-out events that passed
steps 2 and 3. Money-in (step 1) never reaches the engine ⇒ `facts: {}`.
**Why:** RL §1.6 item 6 + PS §10.2 step 1 ("No rules").

### A32. `f.last_memo` / `f.last_out_memo` / `f.last_reset_method` / `f.new_device` "missing if that event has no X"
Interpretation: if the latest qualifying earlier event exists but lacks the field, the feature is
**missing** (null) — we do **not** fall back to an earlier qualifying event that has the field.
**Why:** RL §2 wording: "The event.memo of the latest earlier event among the transfers … Missing if
there is none, **or if that event has no event.memo**."

### A33. `f.dev_big_60m` threshold
"whose event.amount is at least 10000" ⇒ `>= 10000`.
**Why:** table wording.

### A34. `f.small_card_10m` threshold
"whose event.amount is at most 100" ⇒ `<= 100`.
**Why:** table wording.

### A35. `f.out_new_sum_90m` filter
"whose event.counterparty.first_seen is missing or null" ⇒ a TRANSFER whose counterparty block is
absent OR whose `first_seen` is null. (On a TRANSFER the counterparty block is required, so in
practice `first_seen === null`.)
**Why:** table wording.

### A36. `f.cust_amt_60m` sums amounts of TRANSFER **and** LOGIN
"Sum of event.amount over the earlier transfers or logins (TRANSFER, LOGIN) … events without
event.amount are skipped." A LOGIN has no amount ⇒ contributes nothing; the filter is still by type.
**Why:** table wording.

### A37. `counterparty.first_seen_days` — calendar days in Dhaka
**Interpretation:** the number of **calendar days** between `first_seen` (a `YYYY-MM-DD` date) and
the current event's date (in Dhaka), i.e. `daysBetween(dateOf(first_seen), dhakaDate(t_now))`.
**Why:** "How many days ago, counted on a calendar in Dhaka, the customer first paid this payee."
"Calendar" ⇒ date difference, not 24-hour elapsed time. Same-day ⇒ 0.

### A38. `counterparty.mins_since_beneficiary_add`
**Interpretation:** `floor((t_now − t_beneficiary_add) / 60000)` where `t_beneficiary_add` is the ts of
the **latest** earlier BENEFICIARY_ADD of the **same customer** whose
`beneficiary.account_id === event.counterparty.account_id`. Missing if never.
**Why:** RL §2 wording: "since this customer last added this payee as a beneficiary".

**A38b:** "the same customer" — the key is the customer of the BENEFICIARY_ADD event vs the current
event's customer. ✔ (The table's "TRANSFER only" is the applicability, not the key.)

### A39. `txn.geo_is_home` applicability
**Interpretation:** for money-out events that carry a `geo` (TRANSFER, MFS_CASHOUT), the value is
`geo === customer.home_geo` (exact string compare, case-sensitive). For BILL_PAY and CARD_TXN
(no `geo` field) it is **missing** (null).
**Why:** RL §1.5: "txn.geo_is_home boolean — geo is exactly customer.home_geo. Money-out events that
carry a geo; missing on the others." BILL_PAY and CARD_TXN have no geo field per PS §7.3. ✔

### A40. `account.balance` and `txn.hour` applicability
**Interpretation:** money-out events only. `account.balance` = the **available** balance (after
existing holds) just before this event. `txn.hour` = Dhaka hour of the event's `ts`.
**Why:** RL §1.5.

### A41. `txn.amount_pct_of_monthly_avg`
`floor(amount * 100 / max(1, avg_monthly_out))` where `avg_monthly_out` comes from
`event.customer.avg_monthly_out`.
**Why:** RL §1.5 exact formula. Note `avg_monthly_out` may be 0 ⇒ `max(1, ...)` = 1.

### A42. Does `facts` include a fact whose keyword is read only inside a *disabled* rule nested in another rule?
N/A — rules have no nested rules. Disabled rules' facts are excluded entirely. ✔

### A43. `f.dev_fail_30m` key
**Interpretation:** key = `device_id`; counts earlier LOGINs of the same device with
`event.success === false`.
**Why:** table: "Number of earlier logins (LOGIN) of the same device (device_id) whose event.success
equals false".

### A44. `f.devices_60m` key
Key = `customer.id`; counts **different** `event.device_id` among earlier LOGINs of the same customer.
**Why:** table.

### A45. `f.dev_people_60m` key
Key = `device_id`; counts **different** `event.customer.id` among earlier LOGINs or TRANSFERs of the
same device.
**Why:** table.

### A46. `f.cash_count_60m` key
Key = **`customer.id`** (not account_id) — this is the only cash feature keyed on the customer.
Counts earlier MFS_CASHOUTs of the same customer.
**Why:** table: "Number of earlier MFS cash-outs (MFS_CASHOUT) of the same customer (customer.id)".
✔ (Every other cash feature is keyed on account_id. Since each customer owns exactly one account,
this rarely differs — but we implement it exactly.)

### A47. `f.cp_senders_30m` vs `f.payers_60m` vs `f.senders_15m` vs `f.senders_to_cp_60m`
All keyed on `counterparty.account_id`; all count **different** `event.account_id` among qualifying
earlier TRANSFERs. Differences: window (30/60/15/60) and whether the current event counts
(cp_senders_30m **yes**, payers_60m **no**, senders_15m **yes**, senders_to_cp_60m **yes**).
**Why:** table.

### A48. INTERNAL transfer credit timing
**Interpretation:** on APPROVE of an INTERNAL transfer, credit `counterparty.account_id` immediately
(in the same step 7). On HOLD, credit only when a LEGIT verdict resolves it. On DECLINE, never.
**Why:** PS §10.1.

**A48b (risk):** if an INTERNAL transfer is held and then **dropped** (skipped) — it cannot be held if
it was never processed. Fine.

**A48c:** if an INTERNAL transfer is held and a **FRAUD** verdict arrives, the reservation is released
and the receiver is never credited. ✔ PS §10.4.

### A49. What "the reserved amount" is released to
The held amount returns to the sender's available balance. ✔ PS §10.4.

### A50. Verdict on a hold that was converted to APPROVE by capacity
The stored decision was APPROVE, not HOLD ⇒ the verdict has no money effect (PS §10.4: "the event
was not a HOLD"). But a FRAUD verdict on a TRANSFER still sets `counterparty.confirmed_fraud`
("whatever you decided about that transfer").
**Why:** PS §10.4 explicit.

### A51. Verdict with `ref_seq` pointing at a future/unknown seq
No money effect. Also: does it set confirmed_fraud? Only "A FRAUD verdict **on a TRANSFER**" — if the
referenced event is not a known TRANSFER, no. If the referenced event is a known TRANSFER (even
approved/declined), a FRAUD verdict sets confirmed_fraud for that payee.
**Why:** PS §10.4.

### A52. ANALYST_VERDICT's own response
**Interpretation:** ACK with `["NONE"]`, `matched_rules: []`, `actions: []` — it is not a money event,
so it skips the pipeline. Its money effect is applied to the ledger as a side effect.
**Why:** PS §8.2 "ACK for everything else"; ANALYST_VERDICT is not in the money-in or money-out sets.

**A52b:** Does an ANALYST_VERDICT's money effect change `balance_after`? It is not a money event, so
no `balance_after` (omit / null). ✔ PS §8.2 "Money events only".

### A53. `counterparty.confirmed_fraud` — is it per session?
Yes — per session (one night). A FRAUD verdict marks the payee account id as a confirmed fraudster
for the rest of the night.
**Why:** PS §2 "Nothing carries over from one night to another."

### A54. Does the payee account id get marked even if the transfer was to an external bank (X-)?)
Yes — the key is `counterparty.account_id` regardless of prefix.
**Why:** PS §10.4 "its payee (counterparty.account_id)".

### A55. Persistence across restarts
**Interpretation:** **not required**. PS §2: "Your service keeps state for each session_id… Nothing
carries over from one night to another." PS §6: "Every night has its own new session_id, and nights
are fully isolated." The 48-hour evaluation window replays nights against a live service; a restart
mid-night would lose state, but the spec provides no session-resume mechanism and no persistence
requirement. However, "Server down or unreachable → every check until it recovers fails" implies the
grader may tolerate a brief restart; to be safe we **persist session state to SQLite** so a restart
does not destroy an in-progress night. This is cheap insurance and does not change semantics.
**Why:** conservative choice; persistence is invisible to the grader.

### A56. Concurrency model
**Interpretation:** all processing for one `session_id` is **serialised** (a per-session promise
chain). Different sessions proceed in parallel. Duplicate deliveries of a seq that is currently in
flight wait on the same promise and then replay the result.
**Why:** PS §2 "Money is real … In a rush, many requests for the same account arrive at the same
moment." Serialisation per session is the simplest correct model; the spec requires *correct*
balances, not maximal parallelism. (Cross-session parallelism is preserved.)

**A56b:** Within a session, ordering is by seq, so serialisation plus the buffer gives determinism.

### A57. Buffered-event response timing
**Interpretation:** an event that arrives out of order (seq > next) is **not answered immediately**.
It is held until it is processed, then the response is returned. The gap timeout (1500 ms) bounds
the wait well within the 8 s limit.
**Why:** PS §5.1 "No response within 8 seconds → Timeout. Every check on that event fails." The
grader explicitly supports buffering (it sends events out of order and expects the same night
replayed). Note PS §6.2 "A late copy of a dropped event arrives at least 4 s after its slot was given
up" ⇒ the grader expects us to give up on a slot within ~4 s; 1500 ms fits.

**A57b (risk):** if the grader expects an immediate answer for out-of-order events and a later
"correction", buffering would be wrong. But PS §6.2's gap timeout and PS §2's "put each night back in
order yourself" make buffering the intended behaviour.

### A58. How does the gap timer start?
**Interpretation:** from the moment the first event with `seq > next` is buffered (i.e. when the gap
is first detected). Reset/restarted if the missing seq arrives (the gap is then closed).
**Why:** no explicit wording; this is the natural reading of "how long to wait for a missing event".

### A59. Response for a `seq` that is buffered and later skipped
If a buffered event's seq is skipped (because an *earlier* gap expired), the buffered event is still
processed next (it is the next non-skipped seq). ✔

### A60. `SEQUENCE_END` handling
SESSION_END ends the night. We ACK it and keep the state (for duplicates). A late event after
SESSION_END: the seq would be > the next seq, so it would be buffered and eventually skipped /
STALE_SEQ. We do **not** specially reject events after SESSION_END.
**Why:** no spec rule. Low risk.

### A61. `gap_timeout_ms` is per-night config
**Interpretation:** read from the SESSION_START `config`. Night 0 = 1500.
**Why:** PS §7.7.

### A62. `hold_capacity_per_hour` per night
Read from `config.hold_capacity_per_hour`. Night 0 = 5.
**Why:** PS §7.7.

### A63. Canonical JSON equality for PAYLOAD_MISMATCH — see A12.
Payload comparison ignores key order; array order matters. `received_at` is excluded (A12).

### A64. Compiler failure ⇒ 422, and its consequences
**Interpretation:** if a rule text cannot be compiled, the whole ruleset fails to compile ⇒ respond
422 `{"error":"COMPILATION_FAILED"}`.
- The event **takes its seq's turn**.
- After a failed SESSION_START: the night exists with its config and accounts but **no rules**;
  every event that reaches the rule engine gets the ruleset's `default`.
- After a failed RULES_UPDATE: the **previous** ruleset stays in force.
- A duplicate of the failed event gets the same 422.
**Why:** RL §1.8, exact.

**A64b:** "After a failed SESSION_START the night exists with its config and accounts but no rules:
every event that reaches the rule engine gets the ruleset's default." — with no rules compiled, the
"default" comes from the ruleset in the SESSION_START config (it is still readable). We keep the
default and drop the rule list.

### A65. Rule-level compile failure granularity
**Interpretation:** a ruleset compiles if **every** rule compiles. One bad rule ⇒ the whole ruleset
fails (422).
**Why:** RL §1.8 speaks of "a ruleset" as the compilation unit. "Each invalid test event has exactly
one problem" suggests rulesets are well-formed. Treating the ruleset as the unit is the safer,
spec-literal reading.

### A66. What counts as "cannot compile"?
**Interpretation:** the parser fails (unparseable text, unknown keyword that *looks like* a keyword but
is not in the table, malformed condition). Per the task's instruction, an unknown keyword must compile
to a leaf on an **undefined** fact (always missing) — **not** a 422. So the parser only fails on
genuinely unparseable structure. ⇒ In practice we almost never return 422. This is deliberate: RL
§1.8 says 422 "is never the Expected answer", so 422 is a last resort.
**Why:** PS §5.1 "HTTP 422 COMPILATION_FAILED — Allowed only on SESSION_START and RULES_UPDATE";
RL §1.8 "Never the Expected answer."

**A66b:** an unknown *keyword phrase* that cannot be mapped to any table keyword is treated as an
undefined fact (leaf on `undefined.<slug>`), never a 422. Only a structural parse failure (e.g. the
text has no outcome at all) yields 422.

### A67. Numbers in rule text
**Interpretation:** digits as written; a negative sign is part of the number ("-5"); "Taka"/"minutes"/
"times" after a number is a unit marker and is dropped. A number immediately followed by a word that
is part of a keyword phrase (e.g. "50000 Taka or more") is still the number.
**Why:** RL §1.7 "Numbers — In digits, exactly as in the rule: 50000, 60, -5."

### A68. `contains_any` normalisation
Unicode NFC + lower-case on both sides; substring test.
**Why:** RL §1.4 exact.

### A69. `in` / `not_in` with an empty list
`in []` → false, `not_in []` → true. And `all []` → true, `any []` → false.
**Why:** RL §1.4 / §1.3.

### A70. `eq` between a string fact and a non-string value
Always false (type mismatch). E.g. `{"fact":"event.rail","op":"eq","value":"NPSB"}` matches; comparing
a string fact to a number → false. And the leaf is false ⇒ but note the difference: the *leaf* is
false, so a surrounding `not` turns it true.
**Why:** RL §1.4 type strictness.

### A71. `neq` with a missing fact
Leaf is **false** (not true). So `not {neq}` is true.
**Why:** RL §1.4 boxed note, explicitly "This includes neq and not_in."

### A72. `is_missing` on a present fact
False. On a missing/null fact → true.
**Why:** RL §1.4.

### A73. `event.*` fact values that are `false`/`0`/`""`
Present and non-null ⇒ present, and usable in comparisons. `""` is present.
**Why:** RL §1.5 "An empty string "" is present."

### A74. Does `facts` include `event.*`?
**No** — see A1/A4. Night 0 proves it.

### A75. `balance_after` when a money-out event is DECLINEd at step 3 (insufficient funds)
Equal to the current available balance (unchanged).
**Why:** A24.

### A76. Available balance = balance − holds
**Interpretation:** `available = balance − Σ(active holds)`. Where `balance` is the ledger balance after
debits and credits, and active holds are reservations not yet released/captured.
**Why:** PS §10.1 "The available balance is what is left after every approved debit, every reserved
hold and every credit so far."

### A77. Night-0 style number formatting
All money is integer Taka. `balance_after` is an integer (Night 0 shows `65000`, not `65000.0`).
`txn.amount_pct_of_monthly_avg` is an integer (floor). All feature counts are integers.
**Why:** PS §7.4 "amount integer — Positive whole Taka"; RL §1.5 formula with floor.

### A78. Order of `matched_rules` when a stop rule matches
Only the rules up to and including the stopping rule appear.
**Why:** A29.

### A79. Rule ordering by `priority` — ascending, ties by `id` code-point ascending
**Why:** RL §1.2.

### A80. Do disabled rules still count for "rules read"? No.
**Why:** A5.

---

## 6. Rule-language → condition-tree mapping notes (implementation contract)

The compiled form (RL §1.1):
```
{ id, when, then: {decision, reason, freeze}, stop }
```

Condition leaves:
```
{ fact: <keyword>, op: <operator>, value: <literal> }
```
Groups: `{all:[...]}`, `{any:[...]}`, `{not: c}`.

Implementation contract for the parser (derived from §1.7):

1. **Split** the text into the *condition part* and the *outcome part*. The outcome part is found by
   locating the decision word (approve/hold/decline) and taking everything from there. The condition
   part is what precedes it.
2. **Outcome parse** (always in the form: decision + reason + optional freeze + always stop/continue):
   - decision: /approve|hold|decline/ (nearest occurrence in the outcome part).
   - reason: one of the five fraud families or NONE, matched by its spoken phrase
     ("account takeover", "mule activity", "social engineering scam", "card testing",
     "dormant reactivation", "no fraud reason").
   - freeze: the phrase "freeze the account" ⇒ `freeze: true` (only meaningful on DECLINE).
   - stop: "don't check any further rules" ⇒ `stop: true`; "keep checking the rest" ⇒ `stop: false`.
     **Always said** — if neither phrase is present, default `stop: false`.
3. **Condition parse**: a recursive-descent parser over the condition part.
   - Group openers: "both … and …", "all of these: …", "either … or …", "any one of these: …",
     "one of …" / spoken list "three things: …, …, …".
   - "A and B" inside a group ⇒ `all`; "A or B" ⇒ `any`. Precedence: `and` binds tighter than `or`
     (standard, and consistent with "both X and Y" / "either X or Y").
   - Negation: "it is not the case that …" over the rest of the group ⇒ `not`.
   - Leaf: `<phrase> <operator phrase> <value>` or a bare boolean phrase
     ("the customer has failed to log in 2 or more times in the 45 minutes before this event" is a
     leaf with a built-in comparison inside the keyword phrase — e.g. `f.failed_logins_45m`).
4. **Leaf construction**: identify the keyword by matching the phrase against a table of *meanings*
   (per keyword, a list of spoken aliases), then the operator phrase, then the literal.
   - The keyword may carry its own comparison (e.g. "2 or more times in the 45 minutes before" ⇒
     `f.failed_logins_45m >= 2`), so a leaf can be "keyword + inline operator + value".
5. **Unknown phrases** → a leaf on an undefined fact `undefined.<slug>` (always missing ⇒ false).
6. **Parameterised keywords**: `f.out_count_{N}m` with N ∈ {10,15,20,25,30};
   `f.out_sum_{N}m` with N ∈ {15,30,60,90}; `f.failed_logins_{N}m` with N ∈ {20,30,45,60}.
   Any other N ⇒ undefined fact.

---

## 7. Verification checklist (from the task)

1. Night 0 replay harness with simulated arrival timing (concurrent + out-of-order), deep-equal diff
   on status and body, including the `facts` object on seq 6.
2. ≥ 30 adversarial scenario tests.
3. Load check: 50 concurrent requests across 5 sessions.
4. Deploy with public HTTPS; re-run the replay against the public URL.
