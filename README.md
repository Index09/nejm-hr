# Najm HR API

HR system for an engineering & construction company. One Node/Express/MongoDB API serving
two clients: the **admin dashboard** (web) and the **mobile app** (employee / engineer / supervisor).

> Build plan and phase breakdown: [PHASES.md](PHASES.md)

---

## Run it

```powershell
npm install
```

```powershell
copy .env.example .env
```

```powershell
npm run seed:fresh
```

```powershell
npm run dev
```

The API listens on `http://localhost:7000/api/v1` (`PORT` in `.env`).

No MongoDB installed? The full end-to-end check runs against an in-memory one:

```powershell
npm run smoke
```

### Demo accounts — password `najm2026`

| Role | Login (email **or** account number) | Name |
|---|---|---|
| owner | `owner@najm.sa` | مالك النظام |
| pm | `1015000150` | سامي الحربي — مدير مشروع |
| engineer | `2298345521` | خالد منصور — مهندس موقع |
| supervisor | `2387711094` | ناصر الدوسري — مراقب عمال |
| hr | `1122311000` | ريم العنزي — الموارد البشرية |
| finance | `1065502194` | طارق المطيري — المالية |
| employee | `1087745210` | سعيد الغامدي — حارس أمن |

### What the seeder leaves waiting

`npm run seed` also puts 20 requests into the approval chains at different stages, so
`GET /requests/inbox` has something in it whoever you sign in as:

| Signed in as | Waiting to sign | Already decided |
|---|---|---|
| owner | 5 — device, safety order, extras (step 2), manual (step 2), stop worker (step 2) | 2 |
| pm `1015000150` | 6 — two leaves, manual, appoint worker, extras, rental attendance | 2 |
| engineer `2298345521` | 5 — three corrections, two clearances | 1 |
| hr `1122311000` | 5 — three "other", leave (step 2), correction (step 2) | 5 |
| finance `1065502194` | 1 — clearance (step 2) | 0 |
| supervisor, employee | nothing — they sign no step in the seeded chains | |

They are built through the real approval engine, so the codes, the frozen steps and the
"waiting on you" notifications are exactly what the API produces, and every one of them can be
signed through to its final signature and will do real work when it gets there — the smoke test
approves all 16 to prove it.

A seeded request carries `payload.seeded`, which is how a re-run replaces its own and leaves
anything you raised by hand alone. The finished ones are written straight to their final state:
a seeder must not run a type handler, or `npm run seed` would create leaves and move stock.

### The sheets behind them

Four extras sheets and three rental attendance sheets, one of each at every stage, because the
`extra` and `rental` requests are only a pointer at a sheet:

| | draft | pending (has a request) | approved |
|---|---|---|---|
| `/extras` | EX-0004 | EX-0002, EX-0003 | EX-0001 |
| `/rental-attendance` | RA-0003 | RA-0002 | RA-0001 |

The approved rental sheet is already on its workers' statements — posting those credits is what
approving one does, so a seeded approved sheet that skipped them would leave every balance
wrong. The seeder writes them keyed on the sheet, so re-seeding replaces its own lines instead
of paying everybody again.

The approved extras sheet has one row marked paid and three still owed, which is the 820 ريال
the `unpaid` counter on the extras screen shows.

### Postman

Two collections in [`postman/`](postman), one per client, plus a shared environment:

| File | Covers |
|---|---|
| `Najm-HR-Mobile.postman_collection.json` | 56 requests in 10 folders — every route a phone can reach, in the order a tester meets them |
| `Najm-HR-Dashboard.postman_collection.json` | 140 requests in 22 folders — one folder per screen in the dashboard sidebar |
| `Najm-HR-local.postman_environment.json` | `baseUrl` and `token` |

Import all three, pick the environment, then run **Login** in the first folder — a test script
stores `{{token}}` for every other request. In the dashboard collection, run the three requests
in *Pick ids* next; they fill `{{userId}}`, `{{projectId}}` and `{{shiftId}}` from seeded rows,
and the list requests fill the rest as you go.

Between them the two collections cover all 186 routes the server serves. The mobile collection
runs top to bottom on a freshly seeded database: the team is picked before anything is raised
for one of them, and each list stores the id the requests below it need.

---

## How it is put together

```
src/
  config/       env, db connection, constants (every enum + PAGE_SIZE)
  models/       mongoose schemas
  routes/       path + middleware + handler, nothing else
  controllers/  the handlers — they read req and do the work
  middlewares/  auth, permissions, validation, upload, errors
  utils/        the shared logic: time, geo, attendance engine, approvals,
                request handlers, leaves, permissions, codes, notifications,
                email, bunnycdn, firebase (unused), pagination, audit
  seed/         demo data taken from the two prototypes
tests/
  smoke.js      395 end-to-end checks against an in-memory MongoDB
```

**Route → controller. No service layer.** A route file only declares the path, the middleware
chain and the handler; the controller pulls what it needs off `req` and does the work. Logic
shared by more than one controller lives in `utils/`.

---

## Response contract

Every endpoint answers in one of three shapes. Both clients can rely on this blindly.

**Success**

```json
{ "success": true, "message": "Signed in", "data": { "...": "..." } }
```

**Any list** — always paginated, **20 per page, hard-coded**. The client sends only `?page=`.

```json
{
  "success": true,
  "message": "OK",
  "data": {
    "items": [],
    "pagination": { "page": 1, "limit": 20, "total": 57, "pages": 3, "hasNext": true, "hasPrev": false },
    "meta": { "counters": { "...": 0 } }
  }
}
```

`meta` is extra context for the screen (status counters, the day being shown, the filters applied).

**Failure**

```json
{ "success": false, "message": "Account number / email or password is wrong", "code": "BAD_CREDENTIALS" }
```

Validation failures add `errors`:

```json
{
  "success": false,
  "message": "Some fields are invalid",
  "code": "VALIDATION_ERROR",
  "errors": [{ "field": "fromKey", "message": "fromKey must look like YYYY-MM-DD" }]
}
```

`code` is a stable machine string — the clients branch on it, never on `message`.

---

## Auth

Stateless JWT, sent as `Authorization: Bearer <token>`.

```http
POST /api/v1/auth/login
{ "identifier": "1087745210", "password": "najm2026", "device": { "deviceId": "...", "model": "iPhone 15" } }
```

`identifier` accepts **email, account number or employee code** — one field, one endpoint, both clients.

The token payload is:

```json
{ "id": "...", "code": "EMP-0981", "name": "محمد رفيق", "accountNumber": "2311904476",
  "email": "m.rafiq@najm.sa", "role": "employee", "projects": ["..."] }
```

`authenticate` decodes it onto `req.user` without touching the database — that is the whole point
of the stateless token. Endpoints that need the full document add `loadUser`, which puts it on
`req.account` with `shift` and `projects` populated.

The login response also tells the client which app it is for:

```json
{ "token": "...", "user": { "...": "..." }, "permissions": ["attendance:view", "..."], "workspace": "mobile" }
```

| Endpoint | |
|---|---|
| `POST /auth/login` | email or account number + password |
| `GET /auth/me` | refresh the session from the database |
| `POST /auth/change-password` | |
| `POST /auth/forgot-password` | emails a 6-digit code (nodemailer util) |
| `POST /auth/reset-password` | |
| `POST /auth/logout` | drops the device push token |

---

## Roles and permissions

**The role is a plain string on the user document** (`user.role`). There is no join table for
assignment — `owner`, `pm`, `engineer`, `supervisor`, `hr`, `finance`, `employee`.

**What a role may do lives in the `roles` collection** and is editable at runtime:

```json
{ "key": "engineer", "name": "مهندس موقع", "color": "#df3156",
  "permissions": ["attendance:view", "manual_attendance:create", "safety:create"] }
```

A permission is `module:action`. Modules and actions come from `config/constants.js`
(21 modules × 6 actions: `view`, `create`, `update`, `delete`, `approve`, `export`).

Routes are guarded with `permit('employees:view')`. The middleware resolves the caller's role
against the **live** `roles` document through a 60-second cache that is dropped whenever a role
is edited. **Changing a permission applies on the very next request — no token has to be
re-issued.** The smoke test proves this: the same JWT is refused, the owner grants the
permission, and the same JWT is accepted.

`owner` is always full access and its permission list cannot be emptied.

| Endpoint | |
|---|---|
| `GET /roles` | the rules table + user counts |
| `GET /roles/:key` | one role with its permission list |
| `PATCH /roles/:key` | name / colour |
| `PUT /roles/:key/permissions` | replace the list |

The seven roles are fixed (they are the strings a user carries), so there is no create or
delete — only their permission lists change.

---

## The site is a project

A **project is the site**, and attendance is geofenced to it.

```json
{ "name": "برج الريان", "fullName": "مشروع برج الريان", "area": "حي الملقا",
  "location": { "lat": 24.8045, "lng": 46.617 }, "radius": 150,
  "locked": false, "allowedUsers": [] }
```

- `radius` is the **attendance range in metres**. An app punch outside it is refused.
- `locked: true` narrows it further to `allowedUsers` only (that is how the head office works).
- An employee may only punch at a site in their own `user.projects`.

| Endpoint | |
|---|---|
| `GET/POST/PATCH/DELETE /projects` | |
| `PATCH /projects/:id/geofence` | move the centre / change the range |
| `POST /projects/:id/check-location` | test a point against the fence |
| `GET /projects/:id/employees` | |

---

## Shifts

A seven-slot week, **index 0 = Saturday**. An empty slot is a rest day. An `end` that is not
after `start` means the shift crosses midnight — that is how the 20:00 → 08:00 guard shift is
stored, and the engine keeps both punches on the day the shift started.

```json
{ "name": "ليلي متغير — الحراسة", "type": "night", "kind": "weekly",
  "days": [{"start":"18:00","end":"06:00"}, "...", {}],
  "graceMinutes": 10, "punchWindowHours": 3 }
```

- `graceMinutes` — lateness forgiven before a punch counts as late.
- `punchWindowHours` — how long before the start and after the end a punch is accepted.

Creating a shift validates the table: a day longer than 16 hours, shorter than one hour, or a
week with no working day is refused.

---

## Attendance

One document per employee per **work day** (`dayKey`, `YYYY-MM-DD` in company-local time).
Each record freezes a **snapshot of the shift** it was judged against, so editing a shift later
never rewrites history.

### The punch gate

`GET /me/punch/context?lat=&lng=` returns exactly the checks the mobile punch screen draws:

```json
{
  "movement": "in",
  "allowed": false,
  "blockedBy": { "check": "range", "code": "OUTSIDE_PROJECT_RANGE", "message": "داخل نطاق الموقع" },
  "checks": [
    { "key": "active",      "passed": true,  "label": "موظف نشط" },
    { "key": "shift",       "passed": true,  "label": "وردية محددة" },
    { "key": "leave",       "passed": true,  "label": "ليس في إجازة" },
    { "key": "workingDay",  "passed": true,  "label": "وردية اليوم 07:00 – 15:00" },
    { "key": "window",      "passed": true,  "label": "داخل نافذة البصمة" },
    { "key": "range",       "passed": false, "code": "OUTSIDE_PROJECT_RANGE",
      "project": { "name": "الواحة" }, "distance": 820, "radius": 200 },
    { "key": "sequence",    "passed": true,  "label": "غير مكرر" },
    { "key": "device",      "passed": true,  "label": "الجهاز مفعّل" }
  ],
  "project": { "id": "...", "name": "الواحة", "radius": 200 },
  "distance": 820,
  "serverTime": "2026-12-03T06:11:02.004Z"
}
```

`POST /me/punch/in` and `POST /me/punch/out` **re-run every gate server-side** and refuse with
the same `code`, so a tampered client gains nothing. On success the engine computes
`lateMinutes` (after grace), `earlyMinutes`, `workedMinutes` and the status, and stores the
GPS point, the distance and an optional selfie (uploaded to BunnyCDN).

Block codes: `USER_NOT_ACTIVE`, `USER_ON_LEAVE`, `NO_PROJECT_ASSIGNED`, `NO_SHIFT_ASSIGNED`,
`OFF_DAY`, `OUTSIDE_PUNCH_WINDOW`, `OUTSIDE_PROJECT_RANGE`, `PROJECT_LOCKED_FOR_USER`,
`ALREADY_CHECKED_IN`, `NOT_CHECKED_IN_YET`, `ALREADY_CHECKED_OUT`, `LOCATION_REQUIRED`,
`DEVICE_NOT_BOUND`.

### Dashboard side

| Endpoint | |
|---|---|
| `GET /attendance?day=&project=&status=&source=` | the attendance table |
| `GET /attendance/summary` | present / late / absent / leave / manual counters |
| `GET /attendance/board?day=&project=` | one row **per employee**, including those who never punched |
| `GET /attendance/user/:userId?from=&to=` | one employee's record + totals |
| `POST /attendance/manual` | direct admin entry (no chain) |
| `POST /attendance/correct` | correction; appends a before/after entry, never overwrites silently |
| `POST /attendance/prepare` | prepare a date range for a whole site |
| `POST /attendance/close-day` | mark no-shows absent, close dangling check-ins |

Manual-entry reasons `device_broken`, `no_internet`, `external_task`, `training` and
`permission` **do not count as late** — that rule lives in `NON_LATE_REASONS`.

---

## Requests and the approval engine

Every approval flow is one `Request` document: manual attendance, punch correction, leave,
extras, safety gear, rental attendance, stopping or appointing a rental worker, binding a new
device, clearance, and free-form requests. The type-specific body lives in `payload`.

**`ApprovalChain`** holds who signs what, in order — a named person or a role. When a request is
created the chain is **resolved and frozen** into `steps[]`, so staff changes never break an
open request.

```
create  →  steps[0] = pending, the rest waiting
approve →  step signed, next one opens, that approver is notified
approve →  ... until the last step
last    →  status = approved  →  the TYPE HANDLER runs
```

The type handler is the part that makes a request more than a row — it is what actually changes
the world (`utils/requestHandlers.js`). All eleven types are wired:

| Type | What final approval does |
|---|---|
| `manual` | writes the attendance records for every listed employee |
| `correction` | fixes the day and appends the before/after trail |
| `leave` | creates the `Leave`, marks every covered day, flags the employee on leave |
| `device` | binds the new phone to the account |
| `other` | notifies HR |
| `appoint` | starts the rental worker — he can now go on a sheet |
| `stop` | stops him, leaving everything he is still owed on his statement |
| `rental` | locks the attendance sheet and posts every row to a worker's statement |
| `extra` | approves the extras sheet, making its rows payable |
| `safety` | deducts the stock and writes the issue rows |
| `clearance` | returns anything still in his name, ends the employment, closes his papers |

Nothing happens before the last signature — the smoke test asserts that too.

| Endpoint | |
|---|---|
| `GET /requests/inbox` | **what is waiting on my signature** ("موافقاتي") |
| `GET /requests/inbox/count` | the sidebar badge |
| `GET /requests?type=&status=` | the admin view across every type |
| `POST /requests/:id/approve` | `{ note? }` |
| `POST /requests/:id/reject` | `{ note }` |
| `GET /requests/history` | what I already signed |
| `GET /approval-chains`, `GET/PUT /approval-chains/:type` | configure the chain of a type |

---

## Leaves

A `Leave` row only exists once the request is fully approved. While it is `active` the punch
gate refuses every attempt inside its range — that is how "after approval the app stops
recording attendance during the leave days" is enforced.

| Endpoint | |
|---|---|
| `GET /leaves?current=true` | who is on leave right now |
| `GET /leaves/balance/:userId` | days used per type this year, annual quota remaining |
| `POST /leaves` | HR records a leave directly (skips the chain on purpose) |
| `POST /leaves/:id/cancel` | releases the days again |
| `POST /leaves/refresh-statuses` | flips employees on/off leave for today |

---

## Field operations

Five modules that share one rule: **the signature is what changes the world.** Sheets and
orders are drafts until they are approved, and nothing is paid, deducted or started before
the last step signs.

### Rental workers (`/rental-workers`)

A worker hired by the day through a supplier. He is not a system user — he never signs in —
so he lives in his own collection. Appointing and stopping both run through the chain.

| Endpoint | |
|---|---|
| `GET /rental-workers?status=&project=&search=` | with a `byStatus` counter |
| `POST /rental-workers` | creates him at `pending` **and** raises the appointment request |
| `PATCH /rental-workers/:id` | details only — status moves through requests |
| `POST /rental-workers/:id/stop` | raises the stop request; he works until it is signed |
| `GET /rental-workers/:id/ledger` | the statement, with credit / debit / balance |
| `POST /rental-workers/:id/ledger` | `{ kind, description, amount }` — `kind` decides the sign |

### Rental attendance (`/rental-attendance`)

Rental workers have no phone and no geofence, so the site engineer writes their attendance
as a sheet covering a date range.

```
POST   /rental-attendance            open a draft (empty body = every active worker, zero days)
PATCH  /rental-attendance/:id        mark the days — drafts only, days outside the range are dropped
POST   /rental-attendance/:id/submit send it down the chain
```

On approval the sheet is **locked** and every row is posted to that worker's statement at the
rate frozen when the sheet was opened — so a rate change next month cannot rewrite a sheet
that is already signed.

### Extras (`/extras`)

Friday, occasion, or extra hours — one sheet per site per day, for employees and rental
workers together.

**A person may be on only one live sheet per day.** `POST /extras` refuses outright if
anyone on it is already on another sheet (pending or approved) for that date; paying a man
twice for one Friday is the mistake this module exists to stop.

| Endpoint | |
|---|---|
| `GET /extras?type=&status=&from=&to=` | with an `unpaid` total across every approved sheet |
| `POST /extras` | draft; 409 `EXTRA_DUPLICATE` with the names if anyone clashes |
| `POST /extras/:id/submit` | send for approval |
| `PATCH /extras/:id/rows/:rowId/pay` | `{ pay }` — `paid`, `settled`, or `account` |

`account` posts the amount onto a rental worker's statement instead of paying him cash.
Money moves here, never on the signature — approval only makes a row payable.

### Safety (`/safety`)

| Endpoint | |
|---|---|
| `GET /safety/items?low=true` | stock, with `lowItems` and `unitsInStock` |
| `POST /safety/shipments` | an expected delivery — changes no stock |
| `POST /safety/shipments/:id/receive` | **the only place stock goes up**, and only once |
| `POST /safety/items/:id/adjust` | a counted shelf — takes the figure, reports the difference |
| `POST /safety/orders` | raises the request, and answers with the warnings |
| `GET /safety/check?itemId=&userId=` | the re-issue warning on its own, for the order screen |
| `GET /safety/issues?userId=&earlyOnly=true` | the issue log — the proof he got his gear |

Approving an order is what empties the shelf: the handler decrements stock with a guarded
`$inc` (two orders signed at the same moment cannot push it below zero) and writes a
`SafetyIssue` row. Issuing the same item to the same man inside the item's `reissueDays`
window is **flagged, not refused** — gear genuinely gets lost — and the flag is frozen onto
the issue row as `earlyReissue`.

`PATCH /safety/items/:id` deliberately **cannot** write `quantity`. Stock moves in exactly
three places: a received shipment, an issued order, and `POST /safety/items/:id/adjust` —
the storekeeper saying the shelf disagrees with the book. The adjustment takes the counted
figure, answers with the `difference` it made, and writes both numbers into the audit trail,
so the quantity on screen always has a reason behind it.

### Equipment (`/equipment`)

| Endpoint | |
|---|---|
| `GET /equipment?status=&type=&project=` | with a `byStatus` counter |
| `GET /equipment/:id` | the machine plus `usage`: stays, days on site, cost |
| `POST /equipment/:id/assign` | `{ projectId, fromKey }` — closes the stay it was on |
| `POST /equipment/:id/release` | `{ toKey, maintenance? }` — answers with days and cost |

`status` is derived from the log, never typed in. Sending a machine to a new site closes the
open stay, so the log can never show one machine in two places.

---

## HR records and communication

### The staff file (`/users/:id/notes`)

| Endpoint | |
|---|---|
| `POST /users/:id/notes` | a line in the file — newest first, stamped with who wrote it |
| `DELETE /users/:id/notes/:noteId` | remove one |
| `PATCH /users/:id/status` | takes `reason` and `returnDate` alongside `status` |

A verbal warning, a promise made, the reason somebody was stopped — things that decide how a
case is handled later but belong in no other table. Nothing here is generated except one line:
**a status change writes its own note**, because a man stopped with no explanation on file is a
decision nobody can account for six months on. Suspending also records the agreed `returnDate`;
setting him back to `active` clears it.

### Documents (`/documents`)

Papers that expire — iqama, passport, national ID, licence, health card, contract — for
employees **and** rental workers. The point of the collection is `expiryKey`: an iqama that
lapses stops a man working, so HR has to know before it happens.

| Endpoint | |
|---|---|
| `GET /documents/expiring?days=` | the chase list, split into `expired` and `expiringSoon` |
| `POST /documents/expiring/notify` | turns that list into notifications for HR |
| `POST /documents/:id/renew` | `{ expiryKey }` |

`days` defaults to `alerts.documentExpiryDays`. The two lists are separate because an
expired iqama is a different problem from one expiring in three weeks.

**Renewing keeps the old paper.** It is marked `active: false` and points at the new row via
`replacedBy`, so the expiry list only shows live documents while the history of a man's
iqama stays intact.

### Custody (`/custody`)

Company property signed out to someone — a laptop, a SIM, a vehicle, a tool kit. `holder` is
who has it now and answers "who do I chase?"; `log` is every leg it has been through.
`holder: null` means the store.

| Endpoint | |
|---|---|
| `GET /custody` | with `itemsOut` and `valueOut` across everything still out |
| `GET /custody/by-user/:userId` | what one person is holding, and what it is worth |
| `POST /custody/:id/transfer` | `{ toId }` — person to person, no trip through the store |
| `POST /custody/:id/return` | back to the store |

### Clearance (`/clearance`)

**A clearance is a `clearance` request, not a separate collection.** The approval engine
already supplies a code, ordered approvers and a signature trail, so a parallel model would
only be something else to keep in step.

| Endpoint | |
|---|---|
| `GET /clearance/check/:userId` | custody, live documents and open leaves — run this first |
| `POST /clearance` | `{ userId, reason, lastDayKey?, force? }` |
| `GET /clearance/:id` | the request plus what is *still* outstanding now |

`POST` is refused with 409 `CUSTODY_OUTSTANDING` while anything is in his name — that is what
an end-of-service clearance is for. `force: true` pushes it through for written-off items and
is recorded on the request.

The last signature is what ends the employment: anything still in his name is returned to the
store (and named in `appliedResult`), the account is **suspended** so he can no longer sign in
or punch, `endDate` is set, and his documents stop being chased. Suspended is the existing
"no longer works here" state — adding a second word for it would have meant auditing every
headcount query in the system.

### Messages (`/messages`)

Circulars, warnings, tasks, letters and system alerts.

| Endpoint | |
|---|---|
| `POST /messages` | `{ type, subject, body, target, to?/projectId?/role?, needReply?, dueKey? }` |
| `GET /messages/:id` | the message, `stats`, who has not opened it, who owes a reply |
| `GET /messages/:id/receipts?state=unread\|unanswered` | the read/reply grid |

`target` is `all`, `users`, `project` or `role`. **The audience is resolved to a fixed list of
receipts at the moment of sending** — a circular to "everyone on Rayan tower" means the people
who were there that day, so somebody transferred next week does not silently acquire a
warning, and nobody drops off it either. Suspended accounts are left out.

`needReply` is the difference between "I saw it" and "I answered it", which is what a warning
actually needs: reading one sets `readAt`, and only `POST /me/inbox/:id/reply` sets
`repliedAt`. A message somebody has already read cannot be deleted.

---

## Payroll (`/payroll`)

A run is **generated** from the attendance already recorded, **decided** row by row, then
**approved** — and approval is the step that changes things.

| Endpoint | |
|---|---|
| `POST /payroll` | `{ month: 'YYYY-MM', kind? }` — drafts the run |
| `GET /payroll/:id` | the run, its rows and `totals` |
| `PATCH /payroll/:id/rows/:rowId` | `{ decision, base?, note? }` — "I decide per employee" |
| `POST /payroll/:id/approve` | locks the days, settles the extras, pays the rental workers |
| `GET /payroll/:id/payslip/:userId` | one person's working |

### The window

`payroll.cutoffDay` (default 26) means the run covers the **1st of the month up to that
day**, clamped to a short month. One run of each kind per month.

### The rules are frozen onto the run

The deduction settings are copied onto the `Payroll` document when it is generated, so
changing them next month cannot quietly rewrite a payslip that was already signed. Every
figure that went into `net` is kept on the row too — nobody should have to re-run the
calculation to understand a payslip from four months ago.

```
daily          = salary / 30                  (a thirtieth, not the length of the month)
late (minute)  = max(0, lateMinutes - monthlyGrace) * daily / workdayMinutes
late (quarter) = lateMinutes > threshold ? daily / 4 : 0
absence        = absentDays * daily * (absenceMode === 'double' ? 2 : 1)
net            = salary - deductions + approved extras
```

`utils/payroll.js` holds this and touches no database, which is what lets the smoke test
check the maths on its own.

### Nothing is taken without a decision

On `decisionMode: 'manual'` the system never deducts by itself: a row with an absence or
lateness past the grace is marked `pending`, and **`POST /approve` is refused with 409
`DECISIONS_PENDING` while any row is still open.** On `auto` it deducts and the run goes
straight through.

### What approval does

- **Locks the attendance days** in the window — so a correction can no longer move a day
  that has already been paid. `POST /me/requests/correction` refuses a locked day at the
  door with `DAY_LOCKED` rather than after three signatures. Days that have not happened yet
  are never locked, so running the month early does not freeze the rest of it.
- **Settles the extras it paid** — approved rows with `pay: none` in the window are picked
  up into `additions` and marked `settled` against the run's code.
- **Rental runs post the payment** onto each worker's statement as a debit, which zeroes his
  balance and sets `paidTo`. A rental row is not a salary — it is what his own statement,
  built by the attendance sheets, says he is owed.

An approved run cannot be edited or deleted. It is the record.

---

## Mobile endpoints (`/me`)

Scoped to the signed-in account, so the rules table is not consulted — the token already says
who it is.

| Endpoint | Screen |
|---|---|
| `GET /me/home` | the whole home screen in one call: today's shift, punch state, month counters, badges |
| `GET /me/punch/context` | the punch screen's gates |
| `POST /me/punch/in` · `/out` | |
| `GET /me/attendance?month=YYYY-MM` | "سجلّي" + month counters |
| `GET /me/schedule?week=` | the weekly shift table |
| `GET /me/projects?lat=&lng=` | "مواقعي المحددة" with live distance |
| `GET /me/profile` | read-only; edits are made by HR |
| `POST /me/avatar` | the one field an employee may change |
| `GET /me/requests` · `GET /me/requests/:id` · `POST /me/requests/:id/cancel` | "طلباتي" |
| `POST /me/requests/leave` | |
| `POST /me/requests/correction` | |
| `POST /me/requests/other` | |
| `POST /me/requests/device` | new phone activation |
| `POST /me/requests/manual` | engineer / supervisor recording for others |
| `GET /me/team` | the engineer's team with today's status |
| `GET /me/inbox?type=&unread=true` | circulars, warnings, tasks and letters sent to me, with `unread` and `awaitingReply` |
| `GET /me/inbox/:id` | opening it is what marks it read |
| `POST /me/inbox/:id/reply` | the receipt a warning actually needs |
| `GET /me/custody` | what the company has in my name, and what it is worth |
| `GET /me/documents` | my papers and how many days each has left |
| `GET /me/notifications` · `POST /me/notifications/:id/read` · `read-all` | |
| `POST /me/device/push-token` | |

`GET /settings/enums` returns every enum in one call so the clients never hard-code a list,
including `punchBlockCodes` and `punchBlockMessages` — the refusal wording the phone shows
when the gate turns someone away.

---

## Audit trail (`/audit`)

| Endpoint | |
|---|---|
| `GET /audit?entity=&action=&entityId=&actor=&from=&to=&search=` | newest first, without the diffs |
| `GET /audit/:id` | one entry with `before` and `after` |

Every controller that changes state writes through `utils/audit.js`, so the trail is a
by-product of doing the work rather than something anyone has to remember. Nothing updates or
deletes an entry and there is no endpoint that could — these two reads are the whole surface.

The list drops `before`/`after` because they are large; ask for the one entry to see what
actually changed. `search` matches the summary, the entity code or the actor's name, which is
how somebody looks for *what happened to EMP-1042* without knowing the action names. It sits
on `settings:view` rather than a module of its own, so the role cards stay as the prototype
draws them.

---

## Utils

| | |
|---|---|
| `utils/email.js` | nodemailer — password reset, welcome, request decision. Never throws; a failed email cannot fail the request. |
| `utils/bunny.js` | BunnyCDN Storage upload for avatars, punch selfies and attachments. Accepts a multer buffer or a base64 data URL from the mobile camera. |
| `utils/firebase.js` | FCM push. **Present but deliberately not called.** Notifications are written to the `Notification` collection and read back over the API. To switch push on, call `firebase.sendToUser` from `utils/notify.js`. |
| `utils/time.js` | all shift maths — local day keys, punch windows, cross-midnight shifts, late/early/worked minutes. |
| `utils/geo.js` | haversine distance, geofence check, nearest site. |
| `utils/attendanceEngine.js` | the punch gate and status recalculation. |
| `utils/approval.js` | the approval engine — create, approve, reject, cancel. |
| `utils/requestHandlers.js` | what each request type actually does once it is fully signed. |
| `utils/leave.js` | creating and releasing a leave, and the user status that follows it. |
| `utils/safety.js` | the re-issue warning and the guarded stock decrement. |
| `utils/payroll.js` | the deduction maths — no database, so it can be checked on its own. |
| `utils/permissions.js` | reads a role's permission list out of the rules table. |
| `utils/notify.js` | writes a `Notification` (and would be where push is switched on). |
| `utils/code.js` | the sequential codes — `EMP-1501`, `PRJ-06`, `LV-2026-0007`. |
| `utils/paginate.js` | the fixed-20 pagination used by every list. |
| `utils/audit.js` | writes the `AuditLog` trail. |

---

## Configuration

`Setting` is a single document (`GET/PATCH /settings`):

- `company.name`, `company.nameEn`
- `attendance.requirePhotoOnManual` — selfie + GPS required on manual entries
- `attendance.bindAccountToDevice` — one account, one phone; a new phone needs an approved device request
- `alerts.documentExpiryDays` — how far ahead `GET /documents/expiring` looks (default 30)
- `payroll.cutoffDay` — the run covers the 1st up to this day (default 26)
- `payroll.lateMode` — `minute` · `quarter` · `none`
- `payroll.absenceMode` — `day` · `double` · `none`
- `payroll.monthlyGraceMinutes`, `payroll.workdayMinutes`, `payroll.quarterThresholdMinutes`
- `payroll.decisionMode` — `manual` (flag for a human) or `auto` (deduct by itself)

Only switches a built feature actually reads live here.

Timezone is `TZ_OFFSET_MINUTES` (default 180 = Asia/Riyadh). Everything is stored in UTC;
all day boundaries and shift windows are computed in company-local time.

---

## Not built yet

All eight phases of [PHASES.md](PHASES.md) are built.

Out of scope by request: reports, dashboards/analytics, database backup, Odoo integration.
Security is intentionally minimal for now (no rate limiting, no refresh tokens, no 2FA);
passwords are still bcrypt-hashed.
