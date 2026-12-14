/* eslint-disable no-console, no-await-in-loop */
const mongoose = require('mongoose');
const { connectDB } = require('../config/db');

const Role = require('../models/Role');
const User = require('../models/User');
const Project = require('../models/Project');
const Shift = require('../models/Shift');
const Setting = require('../models/Setting');
const ApprovalChain = require('../models/ApprovalChain');
const Attendance = require('../models/Attendance');
const Request = require('../models/Request');
const Leave = require('../models/Leave');
const Notification = require('../models/Notification');
const AuditLog = require('../models/AuditLog');
const Counter = require('../models/Counter');
const RentalWorker = require('../models/RentalWorker');
const RentalSheet = require('../models/RentalSheet');
const Extra = require('../models/Extra');
const SafetyItem = require('../models/SafetyItem');
const SafetyShipment = require('../models/SafetyShipment');
const SafetyIssue = require('../models/SafetyIssue');
const Equipment = require('../models/Equipment');
const Document = require('../models/Document');
const Custody = require('../models/Custody');
const Message = require('../models/Message');
const Payroll = require('../models/Payroll');

const { ensureSequenceAtLeast } = require('../utils/code');
const approval = require('../utils/approval');
const { CODE_PREFIX, REQUEST_TYPE } = require('../config/constants');
const time = require('../utils/time');
const data = require('./data');

/*
 * The password every seeded account gets.
 *
 * `DEFAULT_PASSWORD` was already in the config and in .env, and this
 * ignored it — so a server seeded straight onto a public domain came up
 * with sixteen working logins whose password is written in this file,
 * in the Postman collection and in the README. Setting the variable now
 * actually changes them.
 *
 * Unset, it is still najm2026, so nothing local changes.
 */
const PASSWORD = require('../config/env').defaultPassword;

/**
 * Seeds the rules table, shifts, sites, users and approval chains.
 * Idempotent — running it again updates the same rows instead of duplicating.
 */
async function seed({ fresh = false, quiet = false } = {}) {
  const log = quiet ? () => {} : console.log;

  if (fresh) {
    log('[seed] dropping existing data...');
    await Promise.all([
      Role.deleteMany({}), User.deleteMany({}), Project.deleteMany({}),
      Shift.deleteMany({}), ApprovalChain.deleteMany({}), Attendance.deleteMany({}),
      Request.deleteMany({}), Leave.deleteMany({}), Notification.deleteMany({}),
      AuditLog.deleteMany({}), Counter.deleteMany({}), Setting.deleteMany({}),
      RentalWorker.deleteMany({}), RentalSheet.deleteMany({}), Extra.deleteMany({}),
      SafetyItem.deleteMany({}), SafetyShipment.deleteMany({}), SafetyIssue.deleteMany({}),
      Equipment.deleteMany({}), Document.deleteMany({}), Custody.deleteMany({}),
      Message.deleteMany({}), Payroll.deleteMany({}),
    ]);
  }

  /* ---------- settings ---------- */
  await Setting.current();
  log('[seed] settings ready');

  /* ---------- roles (the rules table) ---------- */
  for (const role of data.roles) {
    await Role.findOneAndUpdate({ key: role.key }, role, { upsert: true, setDefaultsOnInsert: true });
  }
  log(`[seed] ${data.roles.length} roles`);

  /* ---------- shifts ---------- */
  const shiftByKey = {};
  for (const { key, ...shift } of data.shifts) {
    shiftByKey[key] = await Shift.findOneAndUpdate({ name: shift.name }, shift, {
      upsert: true, new: true, setDefaultsOnInsert: true,
    });
  }
  log(`[seed] ${data.shifts.length} shifts`);

  /* ---------- projects (sites) ---------- */
  const projectByKey = {};
  const allowedByKey = {};
  for (const { key, allowedCodes, ...project } of data.projects) {
    projectByKey[key] = await Project.findOneAndUpdate({ name: project.name }, project, {
      upsert: true, new: true, setDefaultsOnInsert: true,
    });
    allowedByKey[key] = allowedCodes || [];
  }
  log(`[seed] ${data.projects.length} sites`);

  /* ---------- users ---------- */
  const userByCode = {};
  for (const row of data.users) {
    const { projects = [], shift, hireDate, ...rest } = row;
    const payload = {
      ...rest,
      projects: projects.map((k) => projectByKey[k]._id),
      shift: shift ? shiftByKey[shift]._id : undefined,
      hireDate: hireDate ? new Date(hireDate) : undefined,
    };

    let user = await User.findOne({ code: row.code });
    if (user) {
      Object.assign(user, payload);
      await user.save();
    } else {
      user = await User.create({ ...payload, password: PASSWORD, mustChangePassword: false });
    }
    userByCode[row.code] = user;
  }
  log(`[seed] ${data.users.length} users (password: ${PASSWORD})`);

  /* ---------- allow-lists of locked sites ---------- */
  for (const key of Object.keys(allowedByKey)) {
    if (!allowedByKey[key].length) continue;
    const project = projectByKey[key];
    project.allowedUsers = allowedByKey[key].map((c) => userByCode[c]?._id).filter(Boolean);
    await project.save();
  }

  /* ---------- approval chains ---------- */
  for (const chain of data.chains) {
    const steps = chain.steps
      .map((step, i) => ({
        order: i + 1,
        approver: step.code ? userByCode[step.code]?._id : null,
        role: step.code ? null : step.role,
        label: step.code ? userByCode[step.code]?.name : 'مالك النظام',
      }))
      .filter((s) => s.approver || s.role);

    await ApprovalChain.findOneAndUpdate(
      { type: chain.type },
      { type: chain.type, name: chain.name, steps, active: true },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.chains.length} approval chains`);

  /* ---------- rental workers ---------- */
  const workerByCode = {};
  for (const row of data.rentalWorkers) {
    const { project, addedBy, ...rest } = row;
    workerByCode[row.code] = await RentalWorker.findOneAndUpdate(
      { code: row.code },
      { ...rest, project: projectByKey[project]._id, addedBy: userByCode[addedBy]?._id },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.rentalWorkers.length} rental workers`);

  /* ---------- safety stock ---------- */
  const itemByName = {};
  for (const item of data.safetyItems) {
    itemByName[item.name] = await SafetyItem.findOneAndUpdate({ name: item.name }, item, {
      upsert: true, new: true, setDefaultsOnInsert: true,
    });
  }
  // a received shipment is already counted in the opening quantities above,
  // so seeding one must not add to the shelf a second time
  for (const row of data.shipments) {
    const { lines, ...rest } = row;
    await SafetyShipment.findOneAndUpdate(
      { code: row.code },
      {
        ...rest,
        lines: lines.map(([name, quantity]) => ({
          item: itemByName[name]._id,
          itemName: name,
          quantity,
        })),
        receivedAt: row.status === 'received' ? new Date(`${row.expectedKey}T08:00:00Z`) : undefined,
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  /*
   * A kit issue log. The "سجل الصرف" tab was reading an endpoint that
   * worked perfectly and had nothing to show, because the seed cleared
   * this collection and never filled it.
   *
   * These are written straight to the collection rather than through
   * `utils/safety.issue()`, for the same reason the shipment above is:
   * the opening quantities in `data.safetyItems` are the shelf AS IT
   * STANDS TODAY, already net of everything handed out. Replaying the
   * issues through the normal path would take the same helmets off the
   * shelf a second time.
   *
   * One man is deliberately given the same item twice inside the reuse
   * window, so `earlyReissue` has a true case to show and the "صرف
   * مبكر" filter is not permanently empty.
   */
  const issueNames = Object.keys(itemByName);
  const issueStaff = Object.values(userByCode).filter((u) => u.status === 'active').slice(0, 6);
  if (issueNames.length && issueStaff.length) {
    const issues = [];
    issueStaff.forEach((person, i) => {
      const item = itemByName[issueNames[i % issueNames.length]];
      issues.push({
        user: person._id,
        name: person.name,
        item: item._id,
        itemName: item.name,
        quantity: 1,
        issuedKey: time.addDays(time.dayKey(), -(14 + i * 9)),
        project: person.projects?.[0] || undefined,
      });
    });
    /* the early re-issue: the first man again, only days later */
    if (issueStaff[0]) {
      const item = itemByName[issueNames[0]];
      issues.push({
        user: issueStaff[0]._id,
        name: issueStaff[0].name,
        item: item._id,
        itemName: item.name,
        quantity: 1,
        issuedKey: time.addDays(time.dayKey(), -3),
        project: issueStaff[0].projects?.[0] || undefined,
        earlyReissue: true,
        previousIssuedKey: time.addDays(time.dayKey(), -14),
      });
    }
    await SafetyIssue.insertMany(issues);
    log(`[seed] ${issues.length} safety issues`);
  }

  log(`[seed] ${data.safetyItems.length} safety items, ${data.shipments.length} shipments`);

  /* ---------- equipment ---------- */
  for (const row of data.equipment) {
    const { at, maintenance, ...rest } = row;
    const assignments = at
      ? [{
        project: projectByKey[at.project]._id,
        projectName: projectByKey[at.project].name,
        fromKey: at.fromKey,
        dailyRate: row.dailyRate,
      }]
      : [];
    let status = 'free';
    if (at) status = 'busy';
    else if (maintenance) status = 'maintenance';

    await Equipment.findOneAndUpdate(
      { code: row.code },
      { ...rest, assignments, status, project: at ? projectByKey[at.project]._id : undefined },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.equipment.length} equipment`);

  /* ---------- documents ---------- */
  let docNo = 0;
  for (const row of data.documents) {
    const { user, worker, ...rest } = row;
    const holder = user ? userByCode[user] : workerByCode[worker];
    docNo += 1;
    await Document.findOneAndUpdate(
      { code: `DOC-${String(docNo).padStart(4, '0')}` },
      {
        ...rest,
        code: `DOC-${String(docNo).padStart(4, '0')}`,
        user: user ? holder._id : undefined,
        worker: worker ? holder._id : undefined,
        holderName: holder.name,
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.documents.length} documents`);

  /* ---------- custody ---------- */
  for (const row of data.custody) {
    const { holder, ...rest } = row;
    const who = holder ? userByCode[holder] : null;
    await Custody.findOneAndUpdate(
      { code: row.code },
      {
        ...rest,
        holder: who?._id,
        holderName: who?.name || 'المستودع',
        status: who ? 'with' : 'returned',
        log: who
          ? [{ fromName: 'المستودع', to: who._id, toName: who.name, dayKey: row.assignedKey }]
          : [],
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.custody.length} custody items`);

  /* ---------- messages ---------- */
  const liveUsers = Object.values(userByCode).filter((u) => u.status !== 'suspended');
  for (const row of data.messages) {
    const { from, to = [], target, ...rest } = row;
    const audience = target === 'all'
      ? liveUsers
      : to.map((c) => userByCode[c]).filter(Boolean);

    await Message.findOneAndUpdate(
      { code: row.code },
      {
        ...rest,
        target,
        from: userByCode[from]._id,
        fromName: userByCode[from].name,
        targetLabel: target === 'all' ? 'الكل' : `${audience.length} شخص`,
        receipts: audience.map((u) => ({ user: u._id })),
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.messages.length} messages`);

  /* ---------- extras ---------- */
  const extraByCode = {};
  for (const row of data.extras) {
    const { rows, project, createdBy, ...rest } = row;
    extraByCode[row.code] = await Extra.findOneAndUpdate(
      { code: row.code },
      {
        ...rest,
        project: projectByKey[project]._id,
        createdBy: userByCode[createdBy]._id,
        rows: rows.map((r) => ({
          user: r.user ? userByCode[r.user]._id : undefined,
          worker: r.worker ? workerByCode[r.worker]._id : undefined,
          /* the name is frozen onto the row, so renaming a man later does not
             rewrite a sheet that was already signed */
          name: r.user ? userByCode[r.user].name : workerByCode[r.worker].name,
          amount: r.amount,
          hours: r.hours,
          note: r.note,
          pay: r.pay,
          paidKey: r.paidKey,
        })),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }
  log(`[seed] ${data.extras.length} extras sheets`);

  /* ---------- rental attendance sheets ---------- */
  const sheetByCode = {};
  for (const row of data.rentalSheets) {
    const { rows, project, createdBy, ...rest } = row;
    sheetByCode[row.code] = await RentalSheet.findOneAndUpdate(
      { code: row.code },
      {
        ...rest,
        project: projectByKey[project]._id,
        createdBy: userByCode[createdBy]._id,
        rows: rows.map((r) => ({
          worker: workerByCode[r.worker]._id,
          workerName: workerByCode[r.worker].name,
          dailyRate: r.dailyRate,
          days: r.days,
          note: r.note,
        })),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }

  /*
   * An approved sheet has already been posted to its workers' statements —
   * that is what approving one does. Post those credits here rather than
   * letting the handler run, and key them on the sheet so a re-run replaces
   * its own lines instead of paying everybody twice.
   */
  for (const sheet of Object.values(sheetByCode)) {
    if (!sheet.locked) continue;
    for (const row of sheet.rows) {
      if (!row.days.length) continue;
      await RentalWorker.updateOne(
        { _id: row.worker },
        { $pull: { ledger: { sheet: sheet._id } } }
      );
      await RentalWorker.updateOne(
        { _id: row.worker },
        {
          $push: {
            ledger: {
              date: sheet.toKey,
              description: `حضور ${sheet.fromKey} — ${sheet.toKey} (${row.days.length} يوم)`,
              amount: row.days.length * row.dailyRate,
              kind: 'credit',
              source: 'sheet',
              by: sheet.createdBy,
              sheet: sheet._id,
            },
          },
        }
      );
    }
  }
  log(`[seed] ${data.rentalSheets.length} rental attendance sheets`);

  /* ---------- requests in flight ---------- */
  /*
   * Built through the real approval engine rather than written straight into
   * the collection, so the codes, the frozen steps and the "waiting on you"
   * notifications are exactly what the API produces. A seeded request carries
   * `payload.seeded`, which is how a re-run finds its own and leaves anything
   * raised by hand alone.
   */
  await Request.deleteMany({ 'payload.seeded': true });

  /** Whoever is entitled to sign the step that is open right now. */
  const signerFor = (request) => {
    const step = request.steps[request.currentStep];
    if (!step) return null;
    if (step.approver) {
      return Object.values(userByCode).find((u) => String(u._id) === String(step.approver));
    }
    return Object.values(userByCode).find((u) => u.role === step.role && u.status === 'active');
  };

  let openCount = 0;
  let doneCount = 0;

  for (const row of data.requests) {
    const requester = userByCode[row.requester];
    if (!requester) continue;

    const payload = { ...(row.payload || {}), seeded: true };
    if (row.subject) payload.userId = userByCode[row.subject]?._id;
    if (row.worker) payload.workerId = workerByCode[row.worker]?._id;
    if (row.project) payload.projectId = projectByKey[row.project]?._id;
    if (row.type === REQUEST_TYPE.MANUAL_ATTENDANCE) payload.users = [payload.userId];
    if (row.type === REQUEST_TYPE.EXTRA) payload.extraId = String(extraByCode[row.sheet]._id);
    if (row.type === REQUEST_TYPE.RENTAL_ATTENDANCE) payload.sheetId = String(sheetByCode[row.sheet]._id);
    if (row.safetyRows) {
      payload.rows = row.safetyRows.map((r) => ({
        userId: userByCode[r.user]?._id,
        name: userByCode[r.user]?.name,
        itemId: itemByName[r.item]?._id,
        quantity: r.quantity,
      }));
    }

    const request = await approval.createRequest({
      type: row.type,
      requester,
      project: row.project ? projectByKey[row.project]?._id : null,
      title: row.summary,
      summary: row.summary,
      payload,
      subjects: row.subject ? [userByCode[row.subject]._id] : [],
    });

    /* a submitted sheet points back at the request that is carrying it */
    if (row.sheet) {
      const sheet = extraByCode[row.sheet] || sheetByCode[row.sheet];
      sheet.request = request._id;
      await sheet.save();
    }

    if (typeof row.stage === 'number') {
      /* Sign the steps already behind it. Never the last one — that signature
         is what runs the type handler, and seeded data must change nothing. */
      const last = request.steps.length - 1;
      for (let i = 0; i < Math.min(row.stage, last); i += 1) {
        const signer = signerFor(request);
        if (!signer) break;
        await approval.approve(request, signer, 'موافق');
      }
      openCount += 1;
    } else {
      /* Finished. Written directly: running a handler here would create real
         leaves and move real stock out of a seeder. */
      const decided = row.stage === 'approved';
      request.steps = request.steps.map((step, i) => {
        const signer = signerFor({ steps: request.steps, currentStep: i });
        return {
          ...step.toObject(),
          status: decided || i < request.steps.length - 1 ? 'approved' : 'rejected',
          actedBy: signer?._id,
          actedByName: signer?.name,
          actedAt: new Date(),
          note: i === request.steps.length - 1 ? row.note : 'موافق',
        };
      });
      request.currentStep = request.steps.length - 1;
      request.status = decided ? 'approved' : 'rejected';
      request.decidedAt = new Date();
      request.decisionNote = row.note;
      request.applied = decided;
      await request.save();
      doneCount += 1;
    }
  }
  log(`[seed] ${data.requests.length} requests — ${openCount} waiting on a signature, ${doneCount} decided`);

  /* ---------- keep generated codes clear of the seeded ones ---------- */
  await ensureSequenceAtLeast(CODE_PREFIX.USER, 1500);
  await ensureSequenceAtLeast(CODE_PREFIX.PROJECT, data.projects.length);
  await ensureSequenceAtLeast(CODE_PREFIX.RENTAL, data.rentalWorkers.length);
  await ensureSequenceAtLeast(CODE_PREFIX.SHIPMENT, 40);
  await ensureSequenceAtLeast(CODE_PREFIX.EQUIPMENT, data.equipment.length);
  await ensureSequenceAtLeast(CODE_PREFIX.DOCUMENT, data.documents.length);
  await ensureSequenceAtLeast(CODE_PREFIX.CUSTODY, data.custody.length);
  await ensureSequenceAtLeast(CODE_PREFIX.MESSAGE, data.messages.length);
  await ensureSequenceAtLeast(CODE_PREFIX.EXTRA, data.extras.length);
  await ensureSequenceAtLeast(CODE_PREFIX.SHEET, data.rentalSheets.length);

  log(`\n--- sign in with any of these (password: ${PASSWORD}) ---`);
  data.users.slice(0, 7).forEach((u) =>
    log(`  ${u.role.padEnd(11)} ${u.accountNumber.padEnd(16)} ${u.name}`)
  );

  return {
    users: Object.keys(userByCode).length,
    projects: Object.keys(projectByKey).length,
    shifts: Object.keys(shiftByKey).length,
    rentalWorkers: Object.keys(workerByCode).length,
    documents: data.documents.length,
    custody: data.custody.length,
    messages: data.messages.length,
    extras: data.extras.length,
    rentalSheets: data.rentalSheets.length,
    requests: data.requests.length,
    userByCode,
    projectByKey,
    workerByCode,
    itemByName,
  };
}

/* run directly: node src/seed/index.js [--fresh] */
if (require.main === module) {
  connectDB()
    .then(() => seed({ fresh: process.argv.includes('--fresh') }))
    .then(async () => {
      await mongoose.disconnect();
      console.log('\n[seed] done');
    })
    .catch(async (err) => {
      console.error('[seed] failed:', err);
      await mongoose.disconnect().catch(() => {});
      process.exit(1);
    });
}

module.exports = { seed, PASSWORD };
