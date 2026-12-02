/**
 * Verifies INACTIVE (deactivated) and SUSPENDED accounts receive NO income:
 * no ROI, no profit share, no direct/level income, no pending releases,
 * no admin wallet sweeps — while an EXPIRED suspension is eligible again.
 *
 * Run: node scripts/verify-inactive-suspended-block.js
 *
 * Uses in-memory MongoDB replica set — real DB is NEVER touched.
 *
 * Scenarios:
 *  1. Auto ROI skips INACTIVE and non-expired SUSPENDED users
 *  2. Auto ROI still runs for a SUSPENDED user whose suspendedUntil has passed
 *  3. Manual ROI excludes INACTIVE/SUSPENDED investors
 *  4. Profit share: blocked investor generates none, blocked upline receives none
 *  5. Direct income: blocked uplines receive nothing
 *  6. distributeProfitShare excludes blocked investors
 *  7. Admin wallet sweeps freeze blocked balances
 *  8. Pending commission auto-release skips blocked accounts
 *  9. Reactivating (ACTIVE) restores ROI
 */
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const User = require('../src/models/User');
const Wallet = require('../src/models/Wallet');
const Investment = require('../src/models/Investment');
const ROIHistory = require('../src/models/ROIHistory');
const Transaction = require('../src/models/Transaction');
const SystemSettings = require('../src/models/SystemSettings');
const roiService = require('../src/services/roiService');
const bonusService = require('../src/services/bonusService');
const walletService = require('../src/services/walletService');

let passed = 0;
let failed = 0;

const ok = (cond, label) => {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}`);
  }
};

const DAY = 24 * 60 * 60 * 1000;

async function main() {
  console.log('Starting in-memory MongoDB replica set...');
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, name: 'status-block' },
  });

  try {
    await mongoose.connect(replSet.getUri('inactive-suspended-block'), {
      serverSelectionTimeoutMS: 10000,
    });
    console.log('Connected.\n');

    // ---------- SEED ----------
    console.log('Seeding...');
    await SystemSettings.create({
      singletonKey: 'GLOBAL_SETTINGS',
      roiProcessingEnabled: true,
      roiTransferEnabled: true,
      profitShareTransferEnabled: true,
      roiMode: 'OVERALL',
      overallRoiPercentage: 1,
      profitShareLevels: [{ level: 1, percentage: 3 }],
      levels: [{ level: 1, percentage: 10 }, { level: 2, percentage: 5 }],
    });

    const upline = await User.create({
      name: 'Upline User',
      email: 'upline@test.com',
      phone: '+10000000001',
      password: 'password123',
      referralCode: 'UPLINE1',
      isActivated: true,
      accountStatus: 'ACTIVE',
    });

    const mkUser = (email, phone, status, suspendedUntil = null) =>
      User.create({
        name: `User ${email}`,
        email,
        phone,
        password: 'password123',
        referralCode: email.split('@')[0].toUpperCase(),
        referredBy: upline._id,
        isActivated: true,
        accountStatus: status,
        suspendedUntil,
      });

    const activeUser = await mkUser('active@test.com', '+10000000002', 'ACTIVE');
    const inactiveUser = await mkUser('inactive@test.com', '+10000000003', 'INACTIVE');
    const suspendedUser = await mkUser('suspended@test.com', '+10000000004', 'SUSPENDED', new Date(Date.now() + 7 * DAY));
    const expiredSuspended = await mkUser('expired@test.com', '+10000000005', 'SUSPENDED', new Date(Date.now() - DAY));

    const mkInvestment = (userId) =>
      Investment.create({
        user: userId,
        originalAmount: 100,
        maxReturnAmount: 200,
        totalRoiEarned: 0,
        totalReturned: 0,
        status: 'ACTIVE',
        roiMode: 'OVERALL',
        roiPercentage: 1,
        startDate: new Date(Date.now() - 2 * DAY),
        createdBy: upline._id,
      });

    const activeInv = await mkInvestment(activeUser._id);
    const inactiveInv = await mkInvestment(inactiveUser._id);
    const suspendedInv = await mkInvestment(suspendedUser._id);
    const expiredInv = await mkInvestment(expiredSuspended._id);

    await Transaction.create([
      { user: activeUser._id, investment: activeInv._id, amount: 100, type: 'INVESTMENT', status: 'COMPLETED' },
      { user: inactiveUser._id, investment: inactiveInv._id, amount: 100, type: 'INVESTMENT', status: 'COMPLETED' },
      { user: suspendedUser._id, investment: suspendedInv._id, amount: 100, type: 'INVESTMENT', status: 'COMPLETED' },
      { user: expiredSuspended._id, investment: expiredInv._id, amount: 100, type: 'INVESTMENT', status: 'COMPLETED' },
    ]);

    await Wallet.create([
      { user: upline._id, totalLifetimeInvestment: 100 },
      { user: activeUser._id, totalInvestmentAmount: 100, totalLifetimeInvestment: 100 },
      { user: inactiveUser._id, totalInvestmentAmount: 100, totalLifetimeInvestment: 100 },
      { user: suspendedUser._id, totalInvestmentAmount: 100, totalLifetimeInvestment: 100 },
      { user: expiredSuspended._id, totalInvestmentAmount: 100, totalLifetimeInvestment: 100 },
    ]);

    // ---------- T1: AUTO ROI ----------
    console.log('\nT1: Auto ROI skips INACTIVE / SUSPENDED, runs for expired suspension');
    const autoResult = await roiService.processAllActiveInvestments(new Date());
    ok(autoResult.errors.length === 0, `no errors (got ${autoResult.errors.length})`);

    const countFor = async (invId) => ROIHistory.countDocuments({ investment: invId });
    ok(await countFor(activeInv._id) === 1, 'active user got ROI');
    ok(await countFor(inactiveInv._id) === 0, 'INACTIVE user got NO ROI');
    ok(await countFor(suspendedInv._id) === 0, 'SUSPENDED user got NO ROI');
    ok(await countFor(expiredInv._id) === 1, 'expired suspension got ROI again');

    const bal = async (uid, field) => (await Wallet.findOne({ user: uid }))[field] || 0;
    ok(await bal(inactiveUser._id, 'roiBalance') === 0, 'INACTIVE roiBalance = 0');
    ok(await bal(suspendedUser._id, 'roiBalance') === 0, 'SUSPENDED roiBalance = 0');
    ok(await bal(expiredSuspended._id, 'roiBalance') > 0, 'expired suspension roiBalance > 0');

    // ---------- T2: MANUAL ROI ----------
    console.log('\nT2: Manual ROI excludes INACTIVE / SUSPENDED');
    const manualResult = await roiService.processManualRoi(2, new Date(Date.now() + 2 * DAY), undefined, {});
    let last = manualResult;
    for (let i = 0; i < 50 && last.status !== 'COMPLETED'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      last = await roiService.processManualRoi(2, new Date(Date.now() + 2 * DAY), last.runId || manualResult.runId, {});
    }

    ok(await countFor(inactiveInv._id) === 0, `INACTIVE still NO ROI after manual (got ${await countFor(inactiveInv._id)})`);
    ok(await countFor(suspendedInv._id) === 0, `SUSPENDED still NO ROI after manual (got ${await countFor(suspendedInv._id)})`);
    ok(await countFor(activeInv._id) === 2, `active user got manual ROI too (got ${await countFor(activeInv._id)})`);

    const skipped = (last.results || []).filter((r) => r.status === 'SKIPPED');
    ok(
      skipped.every((r) => /INACTIVE|SUSPENDED|DELETED/.test(r.reason || '')),
      `skip reasons name the blocked status (${skipped.map((r) => r.reason).join(' | ') || 'excluded from snapshot'})`
    );

    // ---------- T3: PROFIT SHARE ----------
    console.log('\nT3: Profit share gates');
    const withSession = async (fn) => {
      const session = await mongoose.startSession();
      let out;
      await session.withTransaction(async () => { out = await fn(session); });
      session.endSession();
      return out;
    };

    const psFromInactive = await withSession((s) =>
      bonusService.creditProfitShareFromRoi(inactiveUser._id, 10, s, inactiveInv._id)
    );
    ok(psFromInactive.distributed === 0, `INACTIVE investor generates no profit share (got ${psFromInactive.distributed})`);

    const psFromSuspended = await withSession((s) =>
      bonusService.creditProfitShareFromRoi(suspendedUser._id, 10, s, suspendedInv._id)
    );
    ok(psFromSuspended.distributed === 0, `SUSPENDED investor generates no profit share (got ${psFromSuspended.distributed})`);

    upline.accountStatus = 'INACTIVE';
    await upline.save();
    const psToInactiveUpline = await withSession((s) =>
      bonusService.creditProfitShareFromRoi(activeUser._id, 10, s, activeInv._id)
    );
    ok(psToInactiveUpline.distributed === 0, `INACTIVE upline receives no profit share (got ${psToInactiveUpline.distributed})`);

    upline.accountStatus = 'SUSPENDED';
    upline.suspendedUntil = new Date(Date.now() + 7 * DAY);
    await upline.save();
    const psToSuspendedUpline = await withSession((s) =>
      bonusService.creditProfitShareFromRoi(activeUser._id, 10, s, activeInv._id)
    );
    ok(psToSuspendedUpline.distributed === 0, `SUSPENDED upline receives no profit share (got ${psToSuspendedUpline.distributed})`);

    upline.accountStatus = 'ACTIVE';
    upline.suspendedUntil = null;
    await upline.save();
    const psToActiveUpline = await withSession((s) =>
      bonusService.creditProfitShareFromRoi(activeUser._id, 10, s, activeInv._id)
    );
    ok(psToActiveUpline.distributed > 0, `ACTIVE upline receives profit share (got ${psToActiveUpline.distributed})`);

    // ---------- T4: DIRECT INCOME ----------
    console.log('\nT4: Direct income gates');
    for (const [status, label] of [['INACTIVE', 'INACTIVE'], ['SUSPENDED', 'SUSPENDED']]) {
      upline.accountStatus = status;
      upline.suspendedUntil = status === 'SUSPENDED' ? new Date(Date.now() + 7 * DAY) : null;
      await upline.save();
      const income = await withSession((s) =>
        bonusService.creditDirectIncome(upline._id, 100, s, activeInv._id)
      );
      ok(income === null, `${label} upline gets no direct income (got ${JSON.stringify(income)})`);
    }

    upline.accountStatus = 'ACTIVE';
    upline.suspendedUntil = null;
    await upline.save();
    const incomeActive = await withSession((s) =>
      bonusService.creditDirectIncome(upline._id, 100, s, activeInv._id)
    );
    ok(incomeActive !== null, `ACTIVE upline gets direct income`);

    // ---------- T5: distributeProfitShare ----------
    console.log('\nT5: distributeProfitShare source filter');
    const distActive = await bonusService.distributeProfitShare(100, null);
    ok(distActive.distributed > 0, `distribution works with ACTIVE investors (got ${distActive.distributed})`);

    // Block every investor (including the expired suspension) so the
    // distribution has no eligible source at all.
    activeUser.accountStatus = 'INACTIVE';
    await activeUser.save();
    expiredSuspended.accountStatus = 'INACTIVE';
    await expiredSuspended.save();
    const distBlocked = await bonusService.distributeProfitShare(100, null);
    ok(distBlocked.distributed === 0, `no distribution when investors are blocked (got ${distBlocked.distributed})`);

    activeUser.accountStatus = 'ACTIVE';
    await activeUser.save();
    expiredSuspended.accountStatus = 'SUSPENDED';
    expiredSuspended.suspendedUntil = new Date(Date.now() - DAY);
    await expiredSuspended.save();
    const distRestored = await bonusService.distributeProfitShare(100, null);
    ok(distRestored.distributed > 0, `distribution resumes once investors are eligible (got ${distRestored.distributed})`);

    // ---------- T6: WALLET SWEEPS ----------
    console.log('\nT6: Admin wallet sweeps freeze blocked balances');
    for (const uid of [inactiveUser._id, suspendedUser._id]) {
      const w = await Wallet.findOne({ user: uid });
      w.roiBalance = 5;
      w.profitShareBalance = 5;
      await w.save();
    }
    const sweep = await walletService.adminTriggerRoiTransfer();
    const sweepPs = await walletService.adminTriggerProfitShareTransfer();
    ok(sweep.errors.length === 0 && sweepPs.errors.length === 0, 'sweeps ran without errors');
    const iw = await Wallet.findOne({ user: inactiveUser._id });
    const sw = await Wallet.findOne({ user: suspendedUser._id });
    ok(iw.roiBalance === 5 && iw.profitShareBalance === 5, 'INACTIVE balances frozen after sweeps');
    ok(sw.roiBalance === 5 && sw.profitShareBalance === 5, 'SUSPENDED balances frozen after sweeps');

    // ---------- T7: PENDING AUTO-RELEASE ----------
    console.log('\nT7: Pending commission auto-release');
    const activeWallet = await Wallet.findOne({ user: activeUser._id });
    activeWallet.pendingCommissions = 5;
    await activeWallet.save();
    iw.pendingCommissions = 5;
    await iw.save();

    await roiService.processAllActiveInvestments(new Date(Date.now() + 3 * DAY));
    const activeAfter = await Wallet.findOne({ user: activeUser._id });
    const inactiveAfter = await Wallet.findOne({ user: inactiveUser._id });
    ok(activeAfter.pendingCommissions === 0, `ACTIVE pending released (got ${activeAfter.pendingCommissions})`);
    ok(inactiveAfter.pendingCommissions === 5, `INACTIVE pending NOT released (got ${inactiveAfter.pendingCommissions})`);

    // ---------- T8: REACTIVATION RESTORES ROI ----------
    console.log('\nT8: Reactivating restores ROI');
    inactiveUser.accountStatus = 'ACTIVE';
    await inactiveUser.save();
    await roiService.processAllActiveInvestments(new Date(Date.now() + 4 * DAY));
    ok(await countFor(inactiveInv._id) === 1, `re-activated user earns ROI again (got ${await countFor(inactiveInv._id)})`);

    // ---------- SUMMARY ----------
    console.log(`\n===== ${passed} passed, ${failed} failed =====`);
    process.exitCode = failed > 0 ? 1 : 0;
  } catch (err) {
    console.error('FATAL:', err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
    await replSet.stop().catch(() => {});
  }
}

main();
