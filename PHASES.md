# Najm HR System — Build Plan (Phases)

Backend: **Node.js + Express + MongoDB + Mongoose**, stateless **JWT** API serving both the
**Admin Dashboard** (web) and the **Mobile app** (employee / engineer / supervisor).

---

---

## Status

| Phase | State |
|---|---|
| 1 — Foundation | **done** |
| 2 — Auth, users, roles & permissions | **done** |
| 3 — Organisation core (sites, shifts, settings) | **done** |
| 4 — Attendance engine | **done** |
| 5 — Requests & approval engine | **done** |
| 6 — Field operations | **done** |
| 7 — HR records & communication | **done** |
| 8 — Payroll core | **done** |

Every phase is covered by `npm run smoke` — 395 end-to-end checks against an
in-memory MongoDB, no local database needed.


## Ground rules (apply to every phase)

| Rule | Decision |
|---|---|
| Layering | `route -> controller`. Route file only declares path + middleware + handler. Controller collects data from `req` and does the work. No service layer. |
| Auth | Stateless JWT. Token payload = `{ id, accountNumber, name, role, projects[] }`. `authMiddleware` verifies and attaches `req.user`. |
| Login | `identifier` = **email OR accountNumber** + `password`. |
| Roles | Plain string on the user document (`user.role`). **No roles table for assignment.** |
| Permissions | A `roles` collection keyed by that string holds the **changeable** permission list. Read from the `roles` row on each permission check, so changing a role's permissions takes effect immediately without re-issuing tokens. |
| Pagination | Every list endpoint is paginated. **Hard-coded `limit = 20`** (`PAGE_SIZE` constant), client only sends `page`. |
| Response | One envelope for every endpoint (see below). |
| Security | Minimal for now (no rate limiting, no refresh-token rotation, no 2FA). Passwords still hashed with bcrypt. |
| Out of scope | Reports, dashboards/analytics, database backup, Odoo integration. |
| Utils required | `email` (nodemailer), `bunny` (BunnyCDN image upload), `firebase` (push notifications — **written but never called**). |

### Response envelope

```jsonc
// success
{ "success": true, "message": "...", "data": { ... } }

// paginated list
{ "success": true, "data": {
    "items": [ ... ],
    "pagination": { "page": 1, "limit": 20, "total": 57, "pages": 3, "hasNext": true, "hasPrev": false }
}}

// error
{ "success": false, "message": "Human readable", "code": "VALIDATION_ERROR", "errors": [ ... ] }
```

### Endpoint namespaces

| Namespace | Consumer | Purpose |
|---|---|---|
| `/api/v1/auth/*` | both | login, me, change password, forgot/reset |
| `/api/v1/<resource>` | dashboard | full CRUD + admin actions, permission-guarded |
| `/api/v1/me/*` | mobile | self-service, scoped to the logged-in user, no permission matrix needed |

---

## Domain model (what the prototypes actually need)

```
User            role, accountNumber, email, password, projects[], shift, status, salary,
                device binding, job, department, nationality, hireDate
Role            key ("owner" | "pm" | "engineer" | "supervisor" | "hr" | "finance" | "employee")
                + permissions[] ("attendance:view", "payroll:approve", ...)
Project         THE SITE. name, area, location{lat,lng}, radius (attendance range, metres),
                locked + allowedUsers[]
Shift           7-day table [in,out] per weekday (null = off), grace minutes,
                punch window hours, day/night, fixed/weekly
Attendance      one doc per user per day: check-in / check-out, status, lateMinutes,
                workedMinutes, source (app|manual|correction|admin), geo of each punch
AttendanceFix   immutable before/after log of every correction
Request         ONE polymorphic collection for every approval flow
                (manual, correction, leave, extra, safety, rental, stop, appoint, device,
                 clearance, other) + steps[] + currentStep + status
ApprovalChain   type -> ordered approvers (user ids or the OWNER role)
Leave           created when a leave Request is approved; blocks punching in its range
RentalWorker    non-user daily-wage labour + daily attendance sheets + ledger
Extra           Friday / occasion / hours sheets with per-person rows
SafetyItem/Order/Issue   stock, requests, issuing, re-issue warning window
Equipment       assignment to a project with from/to dates
Document        per-user documents + expiry alerts
Custody         items held by an employee, transfers, returns
Clearance       end-of-service multi-step sign-off
Message         circulars / warnings / tasks / letters with read + reply receipts
Notification    in-app feed (push util exists but is not wired)
AuditLog        who did what, written by a shared helper
Setting         single document: cut-off day, deduction rules, alert windows, toggles
Counter         atomic sequence generator for EMP-xxxx / LV-xxxx / MA-xxxx codes
```

---

## Phase 1 ✅ — Foundation

Skeleton the whole app so every later phase just drops files in.

- `package.json`, `.env.example`, `.gitignore`, `README.md`
- `src/config/env.js`, `src/config/db.js`, `src/config/constants.js` (`PAGE_SIZE = 20`, every enum)
- `src/app.js`, `src/server.js`
- `src/utils/` — `ApiError`, `response`, `asyncHandler`, `paginate`, `geo` (haversine),
  `time` (shift windows, late/early, HH:mm math), `code` (counters),
  `email`, `bunny`, `firebase` (unused), `audit`
- `src/middlewares/` — `error`, `notFound`, `upload` (multer memory), `validate`
- `src/routes/index.js` mounting everything under `/api/v1`

**Done when:** `npm run dev` boots, `GET /api/v1/health` returns the envelope.

## Phase 2 ✅ — Auth, Users, Roles & Permissions

- `User` model (bcrypt hook, `comparePassword`, `accountNumber` + `email` unique-sparse)
- `Role` model: `{ key, name, color, permissions: [String], isSystem }`
- `POST /auth/login` (identifier = email **or** accountNumber), `GET /auth/me`,
  `POST /auth/change-password`, `POST /auth/forgot-password`, `POST /auth/reset-password` (email util)
- `authMiddleware` (JWT -> `req.user`), `permit('module:action')` middleware reading the live role cache
- `/users` CRUD, activate/suspend, assign projects, assign shift, reset password, avatar upload (BunnyCDN)
- `GET /roles`, `GET /roles/:key`, `PATCH /roles/:key`, `PUT /roles/:key/permissions`
- Seed: 7 roles with the permission matrix taken from the dashboard prototype + the 14 demo users from the screenshot

**Done when:** every account on the login card logs in and gets the right permission set.

## Phase 3 ✅ — Organisation core

- `Project` (site) CRUD + geofence (`location`, `radius`), lock + allowed users
- `Shift` CRUD with 7-day table, validation (no >16h day, at least one working day), grace, window
- Assign employees to projects (bulk) and to a shift
- `GET /projects/:id/employees`, `GET /shifts/:id/employees`
- `Department` / job titles as light lookups
- `Setting` document + `GET/PUT /settings`

**Done when:** a site has a real lat/lng + range and employees are attached to it.

## Phase 4 ✅ — Attendance engine *(the heart)*

- `GET /me/punch/context` — returns the five gates the mobile punch screen shows:
  `isActive`, `notOnLeave`, `withinShiftWindow`, `withinProjectRange` (+ distance in metres),
  `notDuplicate`, plus today's shift and the nearest allowed project
- `POST /me/punch/in`, `POST /me/punch/out` — re-validates everything server-side,
  computes `late` / `early` / `workedMinutes` against the shift + grace, stores geo + selfie
- `GET /me/attendance` (my record, paginated, month + type filter), `GET /me/schedule` (week)
- Admin: `GET /attendance` (filter by project / date / status / source), `GET /attendance/summary`
- `POST /attendance/manual` — admin direct entry; `POST /attendance/correct` — correction with
  before/after log; `POST /attendance/prepare` — bulk prepare a date range for a project
- Auto-absence marking for days whose shift window has closed with no punch
- Free-punch exception (outside any site) flagged for approval

**Done when:** the punch endpoint refuses every invalid case with a clear reason code.

## Phase 5 ✅ — Requests & approval engine

- `ApprovalChain` CRUD (`/approval-chains`) — per request type, ordered approvers
- Generic `Request` lifecycle: create -> snapshot the chain into `steps[]` -> approve/reject
  step by step -> on final approval run the **type handler** (the side effect)
- Type handlers: `manual` -> write attendance; `correction` -> fix attendance + log;
  `leave` -> create Leave + block punching; `device` -> rebind device; `other` -> notify HR
- `GET /requests` (admin inbox, filters), `GET /requests/:id`,
  `POST /requests/:id/approve`, `POST /requests/:id/reject`, `GET /approvals/mine`
- Mobile: `GET /me/requests`, `POST /me/requests/leave|correction|other|device`
- `Leave` model + balance, substitute employee, document attachment

**Done when:** a leave submitted on mobile walks the chain and ends up blocking punches.

## Phase 6 — Field operations ✅

- `RentalWorker` CRUD, appoint / stop (both via the approval engine), statement
  (advances, allowances, days worked) with a running balance
- Rental attendance sheets for a date range (`POST /rental-attendance`) -> approval ->
  locked, and every row posted to that worker's statement
- `Extra` sheets (Friday / occasion / hours) with duplicate detection per person per day,
  approval, then per-row settlement (cash, settled, or onto a rental worker's statement)
- Safety: `SafetyItem` stock, incoming shipments, orders -> approval -> issue +
  automatic stock deduction + re-issue warning window
- `Equipment` CRUD, assign to a site, release, usage log with days and cost

**Done when:** approving a safety order deducts stock and records the issue. ✅ proven by
`npm run smoke`, along with: the sheet that pays the workers, the duplicate Friday that is
refused, and the machine that cannot be in two places.

## Phase 7 — HR records & communication ✅

- `Document` CRUD + expiry endpoint driven by `alerts.documentExpiryDays`, and renewal
  that keeps the old paper and links it to the new one
- `Custody` items, transfer between holders, return, full hand-over log
- Clearance: a `clearance` **request** (no separate collection — the approval engine
  already gives it a code, ordered approvers and a signature trail), guarded by the
  custody check, and the last signature ends the employment
- `Message` circulars / warnings / tasks / letters, targeting (all / users / project / role),
  read **and** reply receipts; mobile `GET /me/inbox`, `GET /me/inbox/:id`,
  `POST /me/inbox/:id/reply`
- `Notification` feed; `firebase` util present but **not** invoked

**Done when:** a circular reaches the right mobile inboxes and receipts come back. ✅ proven
by `npm run smoke`, along with: reading a warning is not answering it, and a man cannot be
cleared while company property is still in his name.

## Phase 8 — Payroll core ✅

- `Setting.payroll`: cut-off day, late mode, absence mode, monthly grace, auto/manual decision
- `Payroll` run -> rows generated from the attendance already recorded in the window,
  with the rules **frozen onto the run**
- Per-employee decision (deduct / pending / none); on `manual` nothing is taken until a
  human says so, and a run cannot be approved while a row is pending
- Approval locks the days (never a day that has not happened), settles the approved extras
  it paid, and a rental run posts each payment onto the worker's statement

**Done when:** a period can be generated, decided, approved and locked. ✅ proven by
`npm run smoke`, including the deduction maths checked on its own with no database.

*(Reports, dashboards, DB backup and Odoo stay out of scope.)*

---

## Phase order & dependencies

```
1 Foundation
   └─ 2 Auth / Users / Roles
        └─ 3 Projects / Shifts / Settings
             └─ 4 Attendance engine
                  └─ 5 Requests & approvals
                       ├─ 6 Field operations
                       └─ 7 HR records & messaging
                            └─ 8 Payroll core
```
