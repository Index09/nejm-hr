/* ------------------------------------------------------------------
 * Builds postman/Najm-HR-Mobile.postman_collection.json from scratch.
 * One folder per screen in the app, in the order a man meets them.
 * ------------------------------------------------------------------ */
const fs = require('fs');
const path = require('path');

const JSON_HEADER = [{ key: 'Content-Type', value: 'application/json', type: 'text' }];

/** '{{baseUrl}}/me/requests?page=1' -> a Postman url object */
const toUrl = (raw) => {
  const [p, q] = raw.replace('{{baseUrl}}', '').split('?');
  const url = {
    raw,
    host: ['{{baseUrl}}'],
    path: p.split('/').filter(Boolean),
  };
  if (q) {
    url.query = q.split('&').map((pair) => {
      const [key, value = ''] = pair.split('=');
      const optional = key.endsWith('!');
      return { key: optional ? key.slice(0, -1) : key, value, ...(optional ? { disabled: true } : {}) };
    });
    url.raw = `${raw.split('?')[0]}?${url.query.filter((x) => !x.disabled).map((x) => `${x.key}=${x.value}`).join('&')}`
      .replace(/\?$/, '');
  }
  return url;
};

/** A test script that remembers one value for the requests that follow. */
const remember = (pairs) => ({
  listen: 'test',
  script: {
    type: 'text/javascript',
    exec: [
      'const j = pm.response.json();',
      ...Object.entries(pairs).map(([name, expr]) =>
        `try { const v = ${expr}; if (v !== undefined && v !== null && v !== '') pm.collectionVariables.set('${name}', v); } catch (e) {}`),
    ],
  },
});

const make = (method, name, raw, { body, description, saves, form, noAuth } = {}) => {
  const item = {
    name,
    request: {
      method,
      header: form ? [] : JSON_HEADER,
      url: toUrl(raw),
      description,
    },
    response: [],
  };
  if (noAuth) item.request.auth = { type: 'noauth' };
  if (form) item.request.body = { mode: 'formdata', formdata: form };
  else if (body !== undefined) {
    item.request.body = {
      mode: 'raw',
      raw: JSON.stringify(body, null, 2),
      options: { raw: { language: 'json' } },
    };
  }
  if (saves) item.event = [remember(saves)];
  return item;
};

const GET = (name, raw, o) => make('GET', name, raw, o);
const POST = (name, raw, o) => make('POST', name, raw, o);

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

/* ================================================================== */

const folders = [];
const folder = (name, description, item) => folders.push({ name, description, item });

/* ---------------- 1 · session ---------------- */
folder('1 · Session', 'Sign in once; every other request reuses `{{token}}`.', [
  GET('Health', '{{baseUrl}}/health?has!=POST /me/messages/:id/reply', {
    noAuth: true,
    description: 'No token needed, and the one call that says what this build is.\n\n'
      + 'It answers the two things that could not be checked from outside:\n\n'
      + '- `data.routes.total` and `data.routes.groups` — whether the version you are coding '
      + 'against is actually deployed. Enable `?has=POST /me/messages/:id/reply` to ask about one '
      + 'route; `data.has.served` is true or false.\n'
      + '- `data.storage` — `driver` is `local` or `bunny`, and **`publicUrlSet` must be true on '
      + 'a deployed server** or every attachment url comes back pointing at localhost.\n\n'
      + 'The /me routes check the token before they match a path, so a request for a route that '
      + 'does not exist is refused for the missing token rather than reported as missing. That is '
      + 'why this exists.',
  }),

  POST('Login', '{{baseUrl}}/auth/login', {
    noAuth: true,
    body: { identifier: '2298345521', password: 'najm2026' },
    description: '`identifier` is the account number (the iqama / national id on the login card) or '
      + 'the email. Answers the token, the man himself, his sites, his shift, his permissions and '
      + '`workspace` — `mobile` or `dashboard`.\n\n'
      + 'Demo accounts, all with the password `najm2026`:\n\n'
      + '| Account | Role |\n|---|---|\n'
      + '| `1087745210` | employee — night guard, one site |\n'
      + '| `2311904476` | employee — electrician, two sites |\n'
      + '| `2298345521` | engineer |\n'
      + '| `2387711094` | supervisor |\n'
      + '| `1015000150` | project manager |\n'
      + '| `1122311000` | HR |',
    saves: {
      token: "j.data.token",
      userId: "j.data.user.id",
      projectId: "j.data.user.projects && j.data.user.projects[0] && (j.data.user.projects[0].id || j.data.user.projects[0]._id)",
    },
  }),

  GET('Who am I', '{{baseUrl}}/auth/me', {
    description: 'The same session block as login, without signing in again. Call it on resume to '
      + 'pick up a permission or a site that changed while the app was closed.',
  }),

  /* after Login, because unlike /health this one wants a token */
  GET('Routes this build serves', '{{baseUrl}}/health/routes', {
    description: 'The whole list, method and path, for diffing a deployment against this '
      + 'collection. **Needs a token** — any signed-in account will do, which is why it sits '
      + 'below *Login* rather than beside *Health*.',
  }),

  POST('Change password', '{{baseUrl}}/auth/change-password', {
    body: { currentPassword: 'najm2026', newPassword: 'najm2027' },
    description: 'Clears `mustChangePassword` on the account.',
  }),

  POST('Forgot password', '{{baseUrl}}/auth/forgot-password', {
    noAuth: true,
    body: { identifier: '2298345521' },
    description: 'Sends a code that lives 15 minutes.',
  }),

  POST('Reset password', '{{baseUrl}}/auth/reset-password', {
    noAuth: true,
    body: { identifier: '2298345521', code: '123456', newPassword: 'najm2026' },
  }),

  POST('Logout', '{{baseUrl}}/auth/logout', {
    description: 'The token is stateless, so this only writes the audit line. Drop the token on the '
      + 'phone as well.',
  }),

  GET('Enums and wording', '{{baseUrl}}/settings/enums?lang!=en', {
    description: 'Every enum the app draws from, plus the wording in both languages — '
      + '`punchBlockMessages` / `punchBlockMessagesByLang`, `checkLabels`, `requestTitles`, '
      + '`leaveTypeNames`, `stopReason`, `correctionType`, `manualReason`, `extraType`. '
      + 'Cache it on sign-in instead of hard-coding lists in the app.',
  }),
]);

/* ---------------- 2 · home and profile ---------------- */
folder('2 · Home and profile', 'The first screen, and his own file.', [
  GET('Home', '{{baseUrl}}/me/home', {
    description: 'Everything the first screen draws: today’s punch state, his shift, how many '
      + 'requests are waiting on him, unread messages and notifications.',
  }),
  GET('Profile', '{{baseUrl}}/me/profile', {
    description: 'Read-only — HR makes the edits. Carries the annual leave balance and his totals.',
  }),
  GET('My sites', '{{baseUrl}}/me/projects?lat!=24.8045&lng!=46.617', {
    description: 'The sites he may punch at, each with `location` and `radius`. Send `lat` / `lng` '
      + 'and each one also comes back with `distance` and `inside`, so the app can pick the nearest.',
    saves: { projectId: 'j.data.projects[0].id' },
  }),
  GET('My schedule', '{{baseUrl}}/me/schedule?month!=2026-12', {
    description: 'His working days and rest days for the month, from his shift.',
  }),
  GET('My attendance', '{{baseUrl}}/me/attendance?month=2026-12&page=1&status!=late&source!=app', {
    description: '«سجلّي» — 20 days a page, with the month’s counters in `meta`.',
  }),
  {
    name: 'Upload avatar',
    request: {
      method: 'POST',
      header: [],
      url: toUrl('{{baseUrl}}/me/avatar'),
      body: {
        mode: 'formdata',
        formdata: [{ key: 'file', type: 'file', src: [] }],
      },
      description: 'Multipart, field name `file`. A base64 data-url in `selfie` or `photo` on a JSON '
        + 'body works too.',
    },
    response: [],
  },
  GET('My custody', '{{baseUrl}}/me/custody', {
    description: 'The company property in his name, and what it is worth.',
  }),
  GET('My documents', '{{baseUrl}}/me/documents', {
    description: 'His papers and how long each has left before it expires.',
  }),
]);

/* ---------------- 3 · punching ---------------- */
folder('3 · Punching',
  'The gate runs its checks in order and stops at the first that fails, so `blockedBy` is '
  + 'always the one thing to tell him.\n\n'
  + '> Punching only succeeds inside the man’s own shift window and inside his site’s '
  + 'radius. Out of hours these two answer 400 with `OUTSIDE_PUNCH_WINDOW`, which is the gate '
  + 'working — run *Punch context* first and it names the reason.',
  [
    GET('Punch context', '{{baseUrl}}/me/punch/context?lat!=24.8045&lng!=46.617&lang!=en', {
      description: 'Call this before drawing the button. `data.checks` is every gate in order with '
        + '`{key, passed, label}` — the label describes the check **passing**, so it reads as a '
        + 'checklist. `data.blockedBy` is `{code, message}` for the first failure, or null when he '
        + 'may punch.\n\nThe labels and the message follow `Accept-Language` / `?lang=`.',
    }),
    POST('Punch in', '{{baseUrl}}/me/punch/in', {
      body: { lat: 24.8045, lng: 46.617, accuracy: 12, selfie: PHOTO, deviceId: 'abc-123' },
      description: 'Geofenced to the site. The selfie is stored and comes back as '
        + '`data.attendance.checkInPhoto`. `data.distance` is how far out he was, in metres.\n\n'
        + 'A refusal is a 400 carrying the block `code` and the whole checklist in `errors`.',
    }),
    POST('Punch out', '{{baseUrl}}/me/punch/out', {
      body: { lat: 24.8045, lng: 46.617, selfie: PHOTO },
      description: 'Answers the worked minutes and `checkOutPhoto`.',
    }),
  ]);

/* ---------------- 4 · my requests ---------------- */
folder('4 · My requests',
  'Everything he raises himself. Each answers `data.code` (LV-2026-0001) and the frozen '
  + 'approval chain in `steps`.\n\n'
  + '**Attachments** go in `attachments: [...]` — data-urls, or urls from *Upload a file*. '
  + 'They are stored as files, never as base64 in the database, and come back as '
  + '`{key, url, name}` on the request and on the detail the approver reads.',
  [
    GET('My requests', '{{baseUrl}}/me/requests?page=1&status!=pending&type!=leave', {
      description: 'Newest first, each with where it has reached in its chain.',
      saves: { requestId: 'j.data.items[0]._id' },
    }),
    GET('One request', '{{baseUrl}}/me/requests/{{requestId}}', {
      description: 'The full thing: payload, attachments, every step and who signed it.\n\n'
        + '`decision` is how it ended — `{status, note, at, by, step}` — and null while it is still '
        + 'moving. That is the one place to read a rejection reason from.',
    }),
    POST('Cancel a request', '{{baseUrl}}/me/requests/{{requestId}}/cancel', {
      body: { reason: 'لم أعد بحاجة إليه' },
      description: 'Only while it is still pending.',
    }),

    POST('Leave', '{{baseUrl}}/me/requests/leave', {
      body: {
        type: 'sick',
        fromKey: '2027-04-01',
        toKey: '2027-04-03',
        reason: '',
        substituteId: '{{teammateId}}',
        attachments: [PHOTO],
      },
      description: '`type` is annual | sick | emergency | unpaid.\n\n'
        + '- **The medical report is required for a sick leave** — without it, 400 '
        + '`ATTACHMENT_REQUIRED`.\n'
        + '- `reason` is optional. Left blank it falls back to the name of the leave itself '
        + '(«إجازة مرضية»), in the language asked for.\n'
        + '- `substituteId` is the stand-in, and is saved on the request.\n'
        + '- One open leave request at a time: a second is 400 `LEAVE_REQUEST_OPEN`.',
      saves: { requestId: 'j.data.request._id' },
    }),

    POST('Punch correction', '{{baseUrl}}/me/requests/correction', {
      body: {
        dayKey: '2026-11-29',
        correctionType: 'missing_checkout',
        checkOutAt: '2026-11-29T16:00:00.000Z',
        reason: 'نسيت تسجيل الانصراف',
        notes: 'كنت في مهمة خارج الموقع',
        attachments: [PHOTO],
      },
      description: '`correctionType` is missing_checkin | missing_checkout | wrong_project | '
        + 'wrong_time. Send `checkInAt` / `checkOutAt` as full ISO datetimes, and `projectId` for a '
        + 'wrong_project. They are stored exactly as sent and shown to the approver, along with '
        + '`notes` and the attachment.\n\n'
        + 'A day a payroll run has already paid for is refused at the door, not after three '
        + 'signatures.',
    }),

    POST('Any other request', '{{baseUrl}}/me/requests/other', {
      body: {
        category: 'letter',
        title: 'طلب خطاب تعريف',
        details: 'أرجو إصدار خطاب تعريف بالراتب موجّه للبنك.',
        attachments: [],
      },
      description: 'The catch-all. `category` is free text — letter, advance, transfer, whatever the '
        + 'app offers.\n\n'
        + 'For the two-step attachment, run *Upload a file* first — it stores `{{uploadUrl}}` — then:\n\n'
        + '```json\n"attachments": ["{{uploadUrl}}"]\n```\n\n'
        + 'Posting a data-url straight into `attachments` does exactly the same thing in one call.',
    }),

    POST('New device', '{{baseUrl}}/me/requests/device', {
      body: { deviceId: 'new-phone-id', model: 'iPhone 15' },
      description: 'One account is bound to one phone. Until this is approved he cannot punch from '
        + 'the new one.',
    }),

    POST('Manual attendance for the team', '{{baseUrl}}/me/requests/manual', {
      body: {
        users: ['{{teammateId}}'],
        dayKey: '2026-11-28',
        projectId: '{{projectId}}',
        movement: 'both',
        reason: 'device_broken',
        checkInAt: '2026-11-28T05:00:00.000Z',
        checkOutAt: '2026-11-28T14:00:00.000Z',
        notes: 'الجهاز تعطل في الموقع',
        attachments: [PHOTO],
      },
      description: 'Engineer / supervisor only — needs `attendance:create`.\n\n'
        + '`movement` is in | out | both. `reason` is device_broken | no_signal | forgot_phone | '
        + 'new_employee | other.\n\n'
        + '**Times:** full ISO, either `2026-11-28T05:00:00.000Z` (UTC, what the app sends) or '
        + '`2026-11-28T08:00:00+03:00`. Both are accepted and kept exactly as sent. Never send '
        + '`"08:00"` on its own.\n\n'
        + 'The site proof photo goes in `attachments`, and `notes` is saved with it.',
    }),

    POST('Extras — friday / occasion / hours', '{{baseUrl}}/me/requests/extras', {
      body: {
        type: 'hours',
        dayKey: '2026-12-02',
        projectId: '{{projectId}}',
        items: [{ userId: '{{teammateId}}', hours: 4 }],
      },
      description: 'Needs `extras:create` (the app’s `overtime:create` is answered too).\n\n'
        + '`type` is friday | occasion | hours.\n\n'
        + '**The server works out the money, not the phone.** A day is salary ÷ 30 for staff, or the '
        + 'agreed daily rate for hired labour; `hours` is pro-rata over an 8-hour day. Send `amount` '
        + 'on a row only to override it.\n\n'
        + 'One man can only be on one live sheet per day — a second claim is 409 `EXTRA_DUPLICATE`. '
        + 'A rejected sheet claims nobody.',
      saves: { requestId: 'j.data.request && j.data.request._id' },
    }),
  ]);

/* ---------------- the safety order, raised from the field-work screens ---------------- */
const safetyOrder = () =>
    POST('Safety gear order', '{{baseUrl}}/me/requests/safety', {
      body: {
        projectId: '{{projectId}}',
        items: [
          {
            userId: '{{teammateId}}',
            items: ['خوذة', 'حذاء سلامة'],
            variants: [
              { item: 'خوذة', value: 'مهندس' },
              { item: 'حذاء سلامة', value: '42' },
            ],
          },
          {
            userId: '{{rentalWorkerId}}',
            rental: true,
            items: ['خوذة'],
            variants: [{ item: 'خوذة', value: 'عامل' }],
          },
        ],
      },
      description: 'Needs `safety:create`.\n\n'
        + '**The size or the kind.** Three ways in, all ending in the same place — `variant` on the '
        + 'row, frozen onto the hand-over the storekeeper signs against. Pick whichever suits the '
        + 'screen:\n\n'
        + '```json\n'
        + '"variants": [{ "itemId": "...", "item": "حذاء سلامة", "value": "42" }]\n'
        + '"items": ["حذاء سلامة 42"]      // the size on the end of the name\n'
        + '"items": ["كمامة"]               // an item that has no size at all\n'
        + '```\n\n'
        + 'The options come from *Safety catalogue* (`variantLabel`, `variantOptions`) — stop '
        + 'hard-coding 40–45. A value that is not on that list is refused with 400 `BAD_VARIANT`, '
        + 'naming the ones that are.\n\n'
        + '**Hired men go in the same list.** Send his `id` from *Rental men on this site* as '
        + '`userId` with `rental: true`. (`workerId` still works, and an id that turns out to '
        + 'belong to a hired man is matched even with no flag.)\n\n'
        + 'Item **names** are resolved against the catalogue, because that is what the storekeeper’s '
        + 'list shows; `itemIds` is better, since a name can be edited — run *Safety catalogue* '
        + 'first and send `"itemIds": ["{{safetyItemId}}"]` instead. An item nobody stocks comes '
        + 'back 400 `ITEM_NOT_FOUND` naming it — never dropped silently. `data.warnings` lists men '
        + 'asking again inside the reissue period, and anything out of stock.\n\n'
        + 'The shelf is only emptied by the final signature.',
    });

/* ---------------- 5 · waiting for my signature ---------------- */
folder('5 · Waiting for my signature',
  '«بانتظار توقيعي». No permission check on these routes on purpose: the chain frozen onto '
  + 'the request already names who signs it, and that is the thing that was agreed.',
  [
    GET('Waiting for me', '{{baseUrl}}/me/approvals?page=1&type!=leave,manual', {
      description: 'Oldest first, so what has waited longest comes up. `meta.pending` is the total.',
      saves: { approvalId: 'j.data.items[0]._id' },
    }),
    GET('Badge count', '{{baseUrl}}/me/approvals/count', {
      description: 'Just the number, for the tab badge.',
    }),
    GET('One request to judge', '{{baseUrl}}/me/approvals/{{approvalId}}', {
      description: 'Everything the signer needs, **including the attachments the requester sent**.\n\n'
        + 'Draw the buttons from `data.canAct` — do not work it out from his role.',
    }),
    POST('Approve', '{{baseUrl}}/me/approvals/{{approvalId}}/approve', {
      body: { note: 'موافق' },
      description: 'The note is optional here. If this was the last signature, `data.finished` is '
        + 'true and `data.applied` carries what the type handler actually did — the leave it created, '
        + 'the attendance it wrote, the stock it moved.',
    }),
    POST('Reject', '{{baseUrl}}/me/approvals/{{approvalId}}/reject', {
      body: { note: 'غير مبرر' },
      description: '**The reason is required** — without it, 400 `NOTE_REQUIRED`. `note`, `reason` '
        + 'and `rejectionReason` are all accepted on the way in; on the way out there is one field, '
        + '`decisionNote`, and the `decision` block around it.\n\n'
        + '> Running the folder straight through, *Approve* above has already signed '
        + '`{{approvalId}}` and moved it on, so this one answers 403 `NOT_YOUR_STEP`. Re-run '
        + '*Waiting for me* first to pick up the next request.',
    }),
  ]);

/* ---------------- 6 · field work ---------------- */
folder('6 · Field work (engineer / supervisor)',
  'The screens a man runs the site from. Everything here raises a request — nothing is done '
  + 'on the spot.',
  [
    GET('Safety catalogue', '{{baseUrl}}/me/safety/catalog', {
      description: 'The shelf, so the app stops carrying a hard-coded list. Each row: '
        + '`{id, name, nameEn, unit, inStock, low, reissueDays, variantLabel, variantOptions}`.\n\n'
        + '**Sizes and kinds come from here now.** Boots carry '
        + '`variantLabel: "المقاس"` with `variantOptions: ["40".."45"]`; helmets and vests carry '
        + '`"النوع"` with `["عامل","مهندس"]`. Coveralls, harnesses and rain jackets carry letter '
        + 'sizes (`["S","M","L","XL","XXL"]`) — so **never assume a size is a number**; draw '
        + 'whatever `variantOptions` holds. An item with neither has `variantLabel: null` and an '
        + 'empty list — draw no picker. A new size can then be stocked without shipping a build.\n\n'
        + 'The shelf is 16 lines now, not 6: coveralls, harnesses, rubber boots, rain jackets, ear '
        + 'muffs and plugs, face shields, welding masks and gloves, knee pads. Nothing is '
        + 'hard-coded on the phone.',
      saves: { safetyItemId: 'j.data.items[0].id' },
    }),

    POST('Take on a hired man', '{{baseUrl}}/me/rentals', {
      body: {
        projectId: '{{projectId}}',
        name: 'عبد الرحمن داود',
        job: 'حداد',
        dailyRate: 140,
        nationality: 'سوداني',
        iqama: '2498011234',
        phone: '+966 55 000 1122',
        supplier: 'مؤسسة الإمداد',
      },
      description: 'The man turns up at the gate and the engineer takes him on from the phone.\n\n'
        + 'He is created at **`pending`** and the appointment request (`AP-…`) goes up in the same '
        + 'call — a worker nobody signed for must never reach an attendance sheet. He appears in '
        + '*Rental men on this site* straight away, but `status: "pending"` and no `since`; only '
        + 'once the chain is signed does he turn `active` and become claimable.\n\n'
        + 'Required: `projectId`, `name`, `job`, `dailyRate`. Everything else — `nationality`, '
        + '`iqama`, `phone`, `supplier`, `nameEn`, `startKey` — is optional, because the paperwork '
        + 'often follows the man by a day.\n\n'
        + '`startKey` defaults to today. The site must be one of his own: anything else is 403 '
        + '`PROJECT_NOT_YOURS`.\n\n'
        + '**The iqama is the duplicate check.** Sending one that is already on file is 409 '
        + '`WORKER_EXISTS`, and the message names the man and the site he is already on, so the '
        + 'app can say so rather than just refusing.',
    }),

    GET('Rental men on this site', '{{baseUrl}}/me/rentals?projectId={{projectId}}', {
      description: 'Each row `{id, code, name, job, dailyRate, status, since, projectId, site}`. '
        + 'If the man is already signed in on another site today, `dupDate` and `dupSite` say '
        + 'where — that is the duplicate warning the app shows before anyone claims him twice.\n\n'
        + 'Men waiting on their appointment are here too, at `status: "pending"`. Only `active` '
        + 'men can go on a sheet, so draw them differently and leave them unticked.',
      /* the first ACTIVE man — a pending one cannot go on a sheet */
      saves: { rentalWorkerId: 'j.data.items.filter((w) => w.status === "active")[0].id' },
    }),

    /* after the two lists above, because it reads both: the shelf and the hired men */
    safetyOrder(),
    POST('Rental attendance for a range', '{{baseUrl}}/me/rentals/attendance', {
      body: {
        projectId: '{{projectId}}',
        from: '2026-12-01',
        to: '2026-12-03',
        workers: ['{{rentalWorkerId}}'],
      },
      description: 'Needs `rental_attendance:create`. Marks every day in the range present for '
        + 'everyone listed.\n\n'
        + 'The sheet **freezes each man’s daily rate** at the moment it is raised, so a later rate '
        + 'change cannot rewrite history. Nobody is paid until it is signed.',
    }),
    POST('Stop a rental man', '{{baseUrl}}/me/rentals/{{rentalWorkerId}}/stop', {
      body: { date: '2026-12-31', reason: 'no_need', notes: 'انتهت الأعمال في الموقع' },
      description: 'Needs `rental_workers:create`.\n\n'
        + '`reason` is **no_need | worker_request | discipline** — anything else is refused. He keeps '
        + 'working until the request is signed.',
    }),

    GET('Machines', '{{baseUrl}}/me/equipment?projectId!={{projectId}}', {
      description: '`{id, code, name, projectId, from, fromAt, fromTime, down}`. '
        + '**`projectId: null` means it is free to take.** `down` is a machine under repair — '
        + 'it cannot be moved.\n\n'
        + '`from` is the day it arrived and `fromTime` the hour (`"07:30"`), or `null` when '
        + 'nobody recorded one — a machine entered without a time is not "arrived at midnight".',
      saves: {
        /* a free, working one, so the three calls below actually have something to move */
        equipmentId: "(j.data.items.filter(function (e) { return !e.projectId && !e.down; })[0] || j.data.items[0]).id",
      },
    }),
    POST('Bring machines onto the site', '{{baseUrl}}/me/equipment/assign', {
      body: {
        projectId: '{{projectId}}',
        from: '2026-12-05',
        fromTime: '07:30',
        ids: ['{{equipmentId}}'],
      },
      description: 'Several at once. `data.moved` is what came; `data.skipped` is what did not and '
        + 'why — `IN_MAINTENANCE`, `ALREADY_THERE`, or `BEFORE_ARRIVAL` when the hour given is '
        + 'earlier than the one it reached its current site — rather than failing the whole call.\n\n'
        + '**When it arrived.** Three shapes, whichever the screen has:\n\n'
        + '- `from` + `fromTime` — two pickers, `"2026-12-05"` and `"07:30"`\n'
        + '- `fromAt` — one full instant, `"2026-12-05T07:30:00+03:00"`\n'
        + '- neither — now, which is the usual case at the gate\n\n'
        + '`from` on its own still works and records no hour. That is deliberate: an arrival '
        + 'nobody timed is unknown, not midnight.\n\n'
        + '**The day is still what is billed.** A machine on site for two hours is charged the '
        + 'day, as the yard has always counted it. The hour is for the log, not the invoice.\n\n'
        + 'Moving a machine closes the stay it was on at the same moment it starts the new one, '
        + 'so the log has no gap and no overlap.',
    }),
    POST('Report a breakdown / a repair', '{{baseUrl}}/me/equipment/{{equipmentId}}/status', {
      body: { down: true },
      description: 'Send `down: false` when it is running again.',
    }),
    POST('Release a machine', '{{baseUrl}}/me/equipment/{{equipmentId}}/release', {
      body: { toKey: '2026-12-09', toTime: '16:00' },
      description: 'Sends it back to the yard and closes the stay.\n\n'
        + 'Takes the same three shapes as the assign above — `toKey` + `toTime`, a full `toAt`, '
        + 'or nothing for now.\n\n'
        + 'Answers with `days` (what it is billed, both ends inclusive) and `hours` — the real '
        + 'time on site, present only when both ends were timed, and never the basis of the cost.\n\n'
        + 'Released on the day it arrived is normal. Released at an earlier HOUR than it arrived '
        + 'is `BAD_RANGE` — somebody typed in the wrong box.',
    }),
  ]);

/* ---------------- 7 · my team ---------------- */
folder('7 · My team', 'Who this engineer or supervisor looks after.', [
  GET('My team today', '{{baseUrl}}/me/team?page=1&scope!=site&dayKey!=2026-12-05', {
    description: 'Each man with today’s attendance beside him.\n\n'
      + '`scope` is **`site`** (the default — everyone on his sites), **`all`** (the whole company) '
      + 'or **`picked`** (just the team he saved). `meta.picked` lists the ids he has chosen.',
    saves: { teammateId: 'j.data.items[0]._id' },
  }),
  POST('Save my team', '{{baseUrl}}/me/team', {
    body: { userIds: ['{{teammateId}}'] },
    description: 'The men he actually looks after. This used to live on the phone, so it was lost on '
      + 'reinstall and invisible to everyone else — it belongs on the account.\n\n'
      + 'He may only pick from his own sites; anyone else is 403 `USER_NOT_ON_YOUR_SITE`. Read it '
      + 'back with `?scope=picked`.',
  }),
]);

/* ---------------- 8 · messages ---------------- */
folder('8 · Messages',
  'Circulars, warnings and tasks addressed to him — and the letters he sends up.',
  [
    GET('Inbox', '{{baseUrl}}/me/inbox?page=1&unread!=true', {
      description: 'Only what was addressed to him. A recipient never sees the whole receipt grid.\n\n'
        + 'Each row carries a conversation **preview** — `thread {count, lastReply, lastAt, lastBy}` '
        + '— not the whole thing. Open the message for that.',
      saves: { messageId: 'j.data.items[0]._id' },
    }),
    GET('Open a message', '{{baseUrl}}/me/inbox/{{messageId}}', {
      description: 'Opening it marks it read, and the sender sees that come back.\n\n'
        + '`thread` is the conversation with the sender, `[{reply, mine, name, at}]` oldest first. '
        + '`mine` is worked out against whoever is asking, so the same line reads as yours to you '
        + 'and as theirs to them.',
    }),
    POST('Reply to a message', '{{baseUrl}}/me/inbox/{{messageId}}/reply', {
      body: { reply: 'تم الاطلاع، وسألتزم.' },
      description: 'A warning is not answered by reading it — it stays owing a reply until this.\n\n'
        + '**Not once only any more.** Write as often as you like; the answer comes back with '
        + '`thread`, the whole conversation, which is what the chat screen draws.\n\n'
        + 'The *first* line you write is still what marks the warning answered — `myReceipt.reply` '
        + 'and `repliedAt` do not move after it, and that is what "he answered" means on the '
        + 'dashboard.\n\n'
        + 'The conversation is between you and the sender only. A warning sent to five men holds '
        + 'five separate conversations, and none of them sees the others.',
    }),

    POST('Write to the administration', '{{baseUrl}}/me/inbox', {
      saves: { sentMessageId: 'j.data.message.id' },
      body: { subject: 'طلب خطاب تعريف', body: 'أرجو إصدار خطاب تعريف بالراتب.', attachments: [] },
      description: 'Lands in HR’s inbox and the owner’s, because those are the people who '
        + 'answer. Takes `attachments` the same way a request does.',
    }),
    GET('My messages (رسائلي)', '{{baseUrl}}/me/messages?page=1', {
      description: 'What he sent, and who answered.\n\n'
        + '- `thread` — every line in order: `[{reply, mine, name, at}]`. This is the chat screen.\n'
        + '- `conversations` — the same lines split by recipient, for a message that went to '
        + 'several people: `[{userId, name, jobTitle, readAt, thread}]`.\n'
        + '- `stats {sent, read, replied}` and the older `replies[]`, unchanged.\n\n'
        + '`GET /me/inbox?box=sent` is the same list under the other name.',
      saves: { sentMessageId: 'j.data.items[0]._id' },
    }),
    POST('Write back on a message I sent', '{{baseUrl}}/me/messages/{{sentMessageId}}/reply', {
      body: { reply: 'شكرًا لكم.' },
      description: 'The other half of the conversation — answering on something **you** sent, which '
        + 'is what «رسائلي» needed.\n\n'
        + 'Add `to` with a recipient id to write to one person. Left out, the line goes to everyone '
        + 'the message went to; it is stored once per conversation but comes back as one line in '
        + 'your `thread`, not once per recipient.\n\n'
        + 'Only the sender may use this — anyone else gets 404.',
    }),
  ]);

/* ---------------- 9 · notifications ---------------- */
folder('9 · Notifications', 'Push lands here too, so the list is the source of truth.', [
  GET('Notifications', '{{baseUrl}}/me/notifications?page=1&unread!=true', {
    description: 'Every row carries `data` for routing the tap: `{messageId}` on a circular or a '
      + 'message, `{requestId}` on a request, plus `{entity, entityId, code}` on all of them. It is '
      + 'derived from what the notification already points at, so rows written before this existed '
      + 'open too.',
    saves: { notificationId: 'j.data.items[0]._id' },
  }),
  POST('Mark one read', '{{baseUrl}}/me/notifications/{{notificationId}}/read'),
  POST('Mark all read', '{{baseUrl}}/me/notifications/read-all'),
  POST('Save push token', '{{baseUrl}}/me/device/push-token', {
    body: { pushToken: 'fcm-token-here', model: 'iPhone 15', deviceId: 'abc-123' },
    description: 'Call it on every launch — a token is rotated by the OS without warning.',
  }),
]);

/* ---------------- 10 · uploads ---------------- */
folder('10 · Uploads', 'The alternative to posting base64 inside a request body.', [
  {
    name: 'Upload a file',
    request: {
      method: 'POST',
      header: [],
      url: toUrl('{{baseUrl}}/uploads'),
      body: {
        mode: 'formdata',
        formdata: [
          { key: 'file', type: 'file', src: [] },
          { key: 'folder', value: 'requests', type: 'text', disabled: true },
        ],
      },
      description: 'Multipart, field name `file`. Answers `{url, key, size, contentType}`; send the '
        + '`url` back in `attachments: [...]` on any request.\n\n'
        + 'jpeg / png / webp / heic / pdf, up to 8 MB.\n\n'
        + 'Posting the data-url straight into `attachments` still works and is stored exactly the '
        + 'same way — use whichever suits the screen.',
    },
    response: [],
    event: [remember({ uploadUrl: 'j.data.url' })],
  },
]);

/* ------------------------------------------------------------------
 * The order a tester meets them, which is also the order the variable
 * chain needs: the team has to be picked before anything is raised for
 * one of them, or `{{teammateId}}` is still empty when it is first used.
 * ------------------------------------------------------------------ */
const ORDER = [
  'Session',
  'Home and profile',
  'Punching',
  'My team',
  'My requests',
  'Waiting for my signature',
  'Field work (engineer / supervisor)',
  'Messages',
  'Notifications',
  'Uploads',
];

const bare = (name) => name.replace(/^\d+ · /, '');
const ordered = ORDER.map((want) => {
  const f = folders.find((x) => bare(x.name) === want);
  if (!f) throw new Error(`ORDER names a folder that was never built: ${want}`);
  return f;
});
if (ordered.length !== folders.length) {
  throw new Error(`${folders.length} folders built, ${ordered.length} in ORDER`);
}
ordered.forEach((f, i) => { f.name = `${i + 1} · ${bare(f.name)}`; });
folders.length = 0;
folders.push(...ordered);

/* ================================================================== */

const collection = {
  info: {
    _postman_id: 'najm-hr-mobile',
    name: 'Najm HR — Mobile',
    description: `Everything the phone app calls: one login, then \`/me/*\` for the signed-in person.

**Start here.** Run **Login** in *1 · Session*. A test script stores \`{{token}}\`, \`{{userId}}\` and \`{{projectId}}\`; the lists further down store \`{{requestId}}\`, \`{{approvalId}}\`, \`{{teammateId}}\`, \`{{rentalWorkerId}}\` and \`{{equipmentId}}\` as you go, so the folders run top to bottom.

---

### The three things worth reading first

**Attachments.** Send \`attachments: [...]\` on any request — data-urls (\`data:image/jpeg;base64,...\`) or urls from \`POST /uploads\`. They are written as files; base64 is never kept in the database. They come back as \`{key, url, name}\` on the request **and on the detail the approver reads**. One bad entry fails the whole call rather than being dropped silently — a medical report or a site proof is not decoration.

**Language.** Every endpoint honours \`Accept-Language: en\` (or \`?lang=en\`): the punch check labels, the reason a punch is refused, request titles and leave names. Anything not translated falls back to Arabic — a key never reaches the screen. \`GET /settings/enums\` publishes both languages at once for a client that would rather cache them.

**How a request ended.** One field, \`decisionNote\`, with the whole story on \`decision\`:
\`\`\`json
"decision": { "status": "rejected", "note": "غير مبرر",
              "at": "2026-12-05T11:20:00.000Z",
              "by": "سعود القحطاني", "step": "مدير المشروع" }
\`\`\`
\`null\` while the request is still moving.

---

### Conventions

Every answer is \`{success, message, data}\`; a list is \`{items, pagination, meta}\`; a failure is \`{success: false, message, code, errors?}\` — **branch on \`code\`, never on the message**, which is translated.

Paging is fixed at 20. Send \`?page=\` only.

Times are stored UTC and computed in Riyadh wall clock (+03:00). \`dayKey\` is \`YYYY-MM-DD\` local. Send full ISO datetimes — \`2026-12-05T05:00:00.000Z\` or \`2026-12-05T08:00:00+03:00\`; both are kept exactly as sent.

### Permissions behind the supervisor tiles

\`attendance:create\` · \`extras:create\` · \`rental_workers:create\` · \`rental_attendance:create\` · \`safety:create\`

The module is \`extras\`, not \`overtime\` — it covers Friday work and occasions too. The app's \`overtime:create\` is answered alongside it, so nothing needs changing on the phone.

The \`/me/*\` routes themselves carry no permission check: the token already says who it is, and for a signature the frozen chain plus \`canAct\` is the authority.`,
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
  item: folders,
  variable: [
    { key: 'baseUrl', value: 'http://127.0.0.1:7000/api/v1', type: 'string' },
    { key: 'token', value: '', type: 'string' },
    { key: 'userId', value: '', type: 'string' },
    { key: 'projectId', value: '', type: 'string' },
    { key: 'teammateId', value: '', type: 'string' },
    { key: 'requestId', value: '', type: 'string' },
    { key: 'approvalId', value: '', type: 'string' },
    { key: 'messageId', value: '', type: 'string' },
    { key: 'sentMessageId', value: '', type: 'string' },
    { key: 'notificationId', value: '', type: 'string' },
    { key: 'rentalWorkerId', value: '', type: 'string' },
    { key: 'equipmentId', value: '', type: 'string' },
    { key: 'safetyItemId', value: '', type: 'string' },
    { key: 'uploadUrl', value: '', type: 'string' },
  ],
};

const out = path.join(__dirname, '..', 'postman', 'Najm-HR-Mobile.postman_collection.json');
fs.writeFileSync(out, `${JSON.stringify(collection, null, 2)}\n`);

const n = folders.reduce((t, f) => t + f.item.length, 0);
console.log(`${n} requests in ${folders.length} folders`);
folders.forEach((f) => console.log(`  ${f.name} — ${f.item.length}`));
