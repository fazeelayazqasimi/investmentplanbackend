const mongoose = require('mongoose');
const Investment = require('../models/Investment');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const ROIHistory = require('../models/ROIHistory');
const SystemSettings = require('../models/SystemSettings');
const RoiRun = require('../models/RoiRun');
const walletService = require('./walletService');
const bonusService = require('./bonusService');
const { getCapStatus, pauseAllActive, pauseIfCapFull } = require('./capService');
const { getBlockedUserIds, isBlockedUser, getBlockedStatusOf } = require('./accountStatusGuard');

const DAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/**
 * Rounds a number to 2 decimal places safely for currency values.
 */
const roundToTwoDecimals = (value) => {
  return Math.round((value + Number.EPSILON) * 100) / 100;
};

/**
 * Returns the set of user IDs that must never receive income:
 * INACTIVE (deactivated), SUSPENDED (non-expired) and DELETED accounts.
 * See services/accountStatusGuard.js
 */

/**
 * Normalizes a date to midnight UTC — this is the canonical "ROI date"
 * used for duplicate-distribution prevention.
 */
const normalizeToMidnightUTC = (date) => {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/**
 * Calculates the day number for an investment (1-based).
 * Day 1 = startDate, Day 2 = startDate + 1, etc.
 */
const getDayNumber = (startDate, forDate) => {
  const start = normalizeToMidnightUTC(startDate);
  const current = normalizeToMidnightUTC(forDate);
  return Math.floor((current - start) / (1000 * 60 * 60 * 24)) + 1;
};

/**
 * Determines the applicable ROI percentage based on system settings
 * and investment-specific schedule.
 *
 * @param {Object} settings - SystemSettings document
 * @param {Date} forDate
 * @param {Object} [investment] - Investment document (for day-wise schedule snapshot)
 * @returns {{ percentage: number, dayName: string, dayNumber: number }}
 */
const getApplicableRoiPercentage = (settings, forDate, investment = null) => {
  const dayName = DAY_NAMES[new Date(forDate).getUTCDay()];

  // If investment has a day-wise schedule snapshot, use numbered days with cycling
  if (investment && investment.roiMode === 'DAY_WISE' && investment.dayWiseRoiSchedule && investment.dayWiseRoiSchedule.length > 0) {
    const dayNumber = getDayNumber(investment.startDate, forDate);
    const cycleLength = investment.dayWiseRoiSchedule.length;
    const effectiveDay = cycleLength > 0 ? ((dayNumber - 1) % cycleLength) + 1 : dayNumber;
    const entry = investment.dayWiseRoiSchedule.find(e => e.day === effectiveDay);
    if (entry) {
      return { percentage: entry.percentage, dayName: `day_${effectiveDay}`, dayNumber: effectiveDay, cycleDay: dayNumber };
    }
    return { percentage: 0, dayName: `day_${effectiveDay}`, dayNumber: effectiveDay, cycleDay: dayNumber };
  }

  // Fallback: day-of-week for OVERALL mode or legacy investments without schedule
  if (settings.roiMode === 'DAY_WISE') {
    const percentage = settings.dayWiseRoi[dayName] || 0;
    return { percentage, dayName };
  }

  // OVERALL mode
  return { percentage: settings.overallRoiPercentage || 0, dayName };
};

/**
 * Processes ROI for a single investment for a given date.
 * Enforces the 2X cap and duplicate-distribution prevention.
 * Also credits the user's wallet (roiBalance) and creates a matching
 * Transaction record, atomically within the same session.
 *
 * This function is idempotent: calling it twice for the same
 * investment + date will succeed once and safely no-op the second time.
 *
 * @param {Object} investment - Investment document (must be ACTIVE)
 * @param {Object} settings - SystemSettings document
 * @param {Date} forDate - the date this ROI distribution is for
 * @returns {Promise<Object|null>} the created ROIHistory record, or null if skipped
 */
const processInvestmentRoi = async (investment, settings, forDate) => {
  if (investment.status !== 'ACTIVE') {
    return null; // Never process ROI for non-active investments
  }

  // INACTIVE / SUSPENDED / DELETED accounts never earn ROI
  if (await isBlockedUser(investment.user)) {
    return null;
  }

  // Global 2X/3X cap full → pause ALL active investments immediately
  // (even on 0% days / before start date — cap is wallet-global).
  const preCapCheck = await pauseIfCapFull(investment.user);
  if (preCapCheck.paused) {
    return null;
  }

  const roiDate = normalizeToMidnightUTC(forDate);

  // Only process ROI on or after the investment's start date.
  // We intentionally do NOT check endDate here — the 2X cap (maxReturnAmount)
  // is the real termination condition. The modulo cycling logic in
  // getApplicableRoiPercentage already handles repeating day schedules.
  const startMid = investment.startDate ? normalizeToMidnightUTC(investment.startDate) : null;
  if (startMid && roiDate < startMid) return null;

  // Get ROI percentage using investment's snapshot schedule if available
  const globalRoi = getApplicableRoiPercentage(settings, roiDate, investment);
  const percentage = globalRoi.percentage;
  const dayName = globalRoi.dayName;

  // No ROI configured for this day/mode — nothing to do
  if (!percentage || percentage <= 0) {
    return null;
  }

  const session = await mongoose.startSession();

  try {
    let createdRecord = null;

    await session.withTransaction(async () => {
      // Re-fetch investment inside the transaction to get the latest state
      // and prevent race conditions from concurrent processing.
      const freshInvestment = await Investment.findById(investment._id).session(session);

      if (!freshInvestment || freshInvestment.status !== 'ACTIVE') {
        return; // Completed/cancelled between initial fetch and now — abort safely
      }

      // Re-check owner status inside the transaction — the account may
      // have been deactivated/suspended/deleted between the fetch and now.
      if (await isBlockedUser(freshInvestment.user)) {
        return;
      }

      // Fetch wallet for display tracking and 3X cap
      let wallet = await Wallet.findOne({ user: freshInvestment.user }).session(session);
      if (!wallet) {
        const created = await Wallet.create([{ user: freshInvestment.user }], { session });
        wallet = created[0];
      }

      // Global 2X cap — ROI stops when total ROI earned >= totalInvestmentAmount * 2
      const totalMaxReturn = roundToTwoDecimals((wallet.totalInvestmentAmount || 0) * 2);
      const totalReturned = wallet.totalRoiEarned || 0;

      const rawRoiAmount = roundToTwoDecimals(
        (freshInvestment.originalAmount * percentage) / 100
      );

      if (rawRoiAmount <= 0) {
        return;
      }

      const previousTotalReturned = totalReturned;
      const remainingBeforeThisRoi = roundToTwoDecimals(
        totalMaxReturn - previousTotalReturned
      );

      // Phase 2: 2X cap enforcement — ROI stops completely, no pending
      let appliedRoiAmount = rawRoiAmount;
      let status = 'SUCCESS';

      if (rawRoiAmount > remainingBeforeThisRoi && remainingBeforeThisRoi > 0) {
        appliedRoiAmount = remainingBeforeThisRoi;
        status = 'CAPPED';
      } else if (remainingBeforeThisRoi <= 0) {
        appliedRoiAmount = 0;
        status = 'CAPPED';
      }

      appliedRoiAmount = roundToTwoDecimals(Math.max(0, appliedRoiAmount));

      // ==========================================
      // GLOBAL 3X CAP ENFORCEMENT
      // Total eligible earnings (ROI + Direct + Level + ProfitShare)
      // cannot exceed totalLifetimeInvestment * 3.
      // ROI stops completely at 3X — no pending overflow.
      // ==========================================
      const ownInvestment = wallet.totalLifetimeInvestment || wallet.totalInvestmentAmount || 0;
      const currentEligibleEarnings = wallet.totalEligibleEarnings || 0;
      const cap3x = roundToTwoDecimals(ownInvestment * 3);

      let finalAppliedRoi = appliedRoiAmount;

      if (ownInvestment > 0 && appliedRoiAmount > 0) {
        const remaining3x = roundToTwoDecimals(Math.max(0, cap3x - currentEligibleEarnings));
        if (remaining3x <= 0) {
          finalAppliedRoi = 0;
        } else if (appliedRoiAmount > remaining3x) {
          finalAppliedRoi = remaining3x;
        }
      }

      finalAppliedRoi = roundToTwoDecimals(Math.max(0, finalAppliedRoi));

      // If nothing to distribute — ROI cap hit, pause ALL active investments
      if (finalAppliedRoi <= 0) {
        await pauseAllActive(freshInvestment.user, session);
        return;
      }

      const newTotalReturned = roundToTwoDecimals(
        previousTotalReturned + finalAppliedRoi
      );
      const newRemainingReturn = roundToTwoDecimals(
        Math.max(0, totalMaxReturn - newTotalReturned)
      );

      // Update the investment record (for display/history purposes)
      freshInvestment.totalRoiEarned = roundToTwoDecimals(
        freshInvestment.totalRoiEarned + finalAppliedRoi
      );
      freshInvestment.totalReturned = roundToTwoDecimals(
        freshInvestment.totalReturned + finalAppliedRoi
      );

      await freshInvestment.save({ session });

      // Update wallet-level tracking
      const walletTotalMaxReturn = wallet.totalMaxReturn || 0;
      const walletReturnedBefore = wallet.totalReturned || 0;
      wallet.totalRoiEarned = roundToTwoDecimals((wallet.totalRoiEarned || 0) + finalAppliedRoi);
      wallet.totalReturned = roundToTwoDecimals((wallet.totalReturned || 0) + finalAppliedRoi);
      wallet.totalEligibleEarnings = roundToTwoDecimals((wallet.totalEligibleEarnings || 0) + finalAppliedRoi);

      // Detect 2X cycle completion at wallet level
      if (walletTotalMaxReturn > 0 && finalAppliedRoi > 0) {
        const wasBelow = walletReturnedBefore < walletTotalMaxReturn;
        const isAtOrAbove = wallet.totalReturned >= walletTotalMaxReturn;
        if (wasBelow && isAtOrAbove) {
          wallet.cycle2xCompletions = (wallet.cycle2xCompletions || 0) + 1;
        }
      }

      await wallet.save({ session });

      // After this credit, if either 2X or 3X cap is now full → pause ALL
      // active investments (session-safe: after wallet.save so the fresh
      // totals are visible to the in-session check).
      if (getCapStatus(wallet)) {
        await pauseAllActive(freshInvestment.user, session);
      }

      // Create the ROI ledger record
      const records = await ROIHistory.create(
        [
          {
            user: freshInvestment.user,
            investment: freshInvestment._id,
            roiPercentage: percentage,
            roiAmount: finalAppliedRoi,
            originalInvestmentAmount: freshInvestment.originalAmount,
            previousTotalReturned,
            newTotalReturned,
            remainingReturn: newRemainingReturn,
            roiDate,
            roiDay: dayName,
            roiMode: freshInvestment.roiMode || settings.roiMode,
            transactionType: 'ROI',
            status,
          },
        ],
        { session }
      );

      createdRecord = records[0];

      // Credit the applied ROI to roiBalance (within 2X + 3X caps)
      if (finalAppliedRoi > 0) {
        await walletService.adjustWalletBalance({
          userId: freshInvestment.user,
          balanceField: 'roiBalance',
          amount: finalAppliedRoi,
          type: 'ROI',
          investmentId: freshInvestment._id,
          description: `ROI credit (${percentage}%) for investment on ${roiDate.toISOString().split('T')[0]}`,
          reference: createdRecord._id.toString(),
          createdBy: null,
          session,
        });

        // Distribute profit share from ROI to uplines
        await bonusService.creditProfitShareFromRoi(
          freshInvestment.user,
          finalAppliedRoi,
          session,
          freshInvestment._id
        );
      }
    });

    return createdRecord;
  } catch (error) {
    // Duplicate distribution attempt for this investment + date —
    // this is expected/safe behavior, not a failure. Treat as a no-op.
    if (error.code === 11000) {
      return null;
    }
    throw error;
  } finally {
    session.endSession();
  }
};

/**
 * Processes ROI for ALL active investments for a given date (defaults
 * to today). This is the entry point that a future cron job will call.
 *
 * @param {Date} [forDate=new Date()]
 * @returns {Promise<{ processed: number, skipped: number, errors: Array }>}
 */
const processAllActiveInvestments = async (forDate = new Date()) => {
  const settings = await SystemSettings.getSettings();

  if (!settings.roiProcessingEnabled) {
    return { processed: 0, skipped: 0, errors: [], message: 'ROI processing is disabled' };
  }

  // Exclude investments owned by blocked accounts (INACTIVE/SUSPENDED/DELETED)
  // — they earn no ROI and trigger no profit share.
  const blockedUserIds = await getBlockedUserIds();
  const activeInvestments = await Investment.find({
    status: 'ACTIVE',
    ...(blockedUserIds.length > 0 && { user: { $nin: blockedUserIds } }),
  });

  let processed = 0;
  let skipped = 0;
  const errors = [];

  for (const investment of activeInvestments) {
    try {
      // Transient write conflicts are retried — they are not failures.
      const result = await withTransientRetry(() =>
        processInvestmentRoi(investment, settings, forDate)
      );
      if (result) {
        processed += 1;
      } else {
        skipped += 1;
      }
    } catch (error) {
      errors.push({ investmentId: investment._id.toString(), message: error.message });
    }
  }

  // --- PENDING AUTO-RELEASE after daily ROI ---
  // For all users with pending commissions, check if pending can fit under 3X cap
  const wallets = await Wallet.find({ pendingCommissions: { $gt: 0 } });
  let releasedCount = 0;
  const pendingMultiplier = settings.pendingReleaseMultiplier || 3;
  const blockedIdSet = new Set(blockedUserIds.map((id) => id.toString()));

  for (const wallet of wallets) {
    // Never release funds for blocked accounts
    if (blockedIdSet.has(wallet.user.toString())) continue;

    const lifetimeInv = wallet.totalLifetimeInvestment || wallet.totalInvestmentAmount || 0;
    const cap3x = roundToTwoDecimals(lifetimeInv * 3);
    const eligible = wallet.totalEligibleEarnings || 0;
    const remaining = roundToTwoDecimals(Math.max(0, cap3x - eligible));
    const pending = wallet.pendingCommissions || 0;

    if (pending > 0 && remaining > 0) {
      const totalInv = lifetimeInv;
      const maxFromPending = roundToTwoDecimals(totalInv * pendingMultiplier);
      const releaseAmount = roundToTwoDecimals(Math.min(pending, maxFromPending, remaining));
      if (releaseAmount > 0) {
        wallet.pendingCommissions = roundToTwoDecimals(pending - releaseAmount);
        wallet.mainBalance = roundToTwoDecimals((wallet.mainBalance || 0) + releaseAmount);
        wallet.totalEligibleEarnings = roundToTwoDecimals(eligible + releaseAmount);
        await wallet.save();
        await Transaction.create({
          user: wallet.user,
          type: 'PENDING_RELEASE',
          amount: releaseAmount,
          balanceBefore: roundToTwoDecimals(pending),
          balanceAfter: roundToTwoDecimals(wallet.pendingCommissions),
          description: `Auto-released pending to main - $${releaseAmount} (${pendingMultiplier}× total investment $${totalInv}, remaining cap: $${remaining})`,
          status: 'COMPLETED',
        });
        // Release may have filled the 3X cap → pause all active investments
        if (getCapStatus(wallet)) {
          await pauseAllActive(wallet.user);
        }
        releasedCount++;
      }
    }
  }

  return { processed, skipped, errors, released: releasedCount };
};

/**
 * Fetches ROI history for a specific investment (must belong to the
 * requesting user, unless bypassOwnershipCheck is true for admin use).
 */
const getInvestmentRoiHistory = async (investmentId, userId, bypassOwnershipCheck = false) => {
  const investment = await Investment.findById(investmentId).lean();

  if (!investment) {
    const error = new Error('Investment not found');
    error.statusCode = 404;
    throw error;
  }

  if (!bypassOwnershipCheck && investment.user.toString() !== userId.toString()) {
    const error = new Error('You are not authorized to view this ROI history');
    error.statusCode = 403;
    throw error;
  }

  const history = await ROIHistory.find({ investment: investmentId })
    .sort({ roiDate: -1 })
    .lean();

  return history;
};

/**
 * Fetches all ROI history for a specific user across all their investments.
 */
const getUserRoiHistory = async (userId, { page = 1, limit = 20 } = {}) => {
  const skip = (page - 1) * limit;

  const [history, total] = await Promise.all([
    ROIHistory.find({ user: userId })
      .sort({ roiDate: -1 })
      .skip(skip)
      .limit(limit)
      .populate({ path: 'investment', select: 'originalAmount status' })
      .lean(),
    ROIHistory.countDocuments({ user: userId }),
  ]);

  return {
    history,
    pagination: {
      page: Number(page),
      limit: Number(limit),
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

/**
 * How long a single HTTP request is allowed to spend processing manual
 * ROI ("one chunk"). Kept well under the serverless function limit
 * (Vercel default ~10s) so a request always returns progress instead
 * of being killed mid-run. Override with ROI_CHUNK_BUDGET_MS.
 */
const MANUAL_ROI_CHUNK_BUDGET_MS = Number(process.env.ROI_CHUNK_BUDGET_MS) || 6000;

// How long one worker may hold the run's lease. Covers a full chunk
// (budget + overhead); a crashed/timed-out worker's lease expires and
// the next request takes over automatically.
const MANUAL_ROI_LEASE_MS = 30000;

/**
 * MongoDB write conflicts (code 112) and other transient transaction
 * errors are NOT real failures — another transaction was writing the
 * same document (shared upline wallet, overlapping worker). The
 * transaction was already aborted by the server, so simply running it
 * again is safe and is the officially recommended handling.
 */
const isTransientRoiError = (error) => {
  if (!error) return false;
  const labels = error.errorLabels || error.labels;
  if (Array.isArray(labels) && labels.includes('TransientTransactionError')) return true;
  // 112 = WriteConflict, 20 = DuplicateKey (handled elsewhere too),
  // 251 = NoSuchTransaction, 244 = TemporarilyUnavailable.
  if ([112, 20, 251, 244].includes(error.code)) return true;
  return /write conflict|transient transaction/i.test(error.message || '');
};

/**
 * Runs `fn`, retrying transient transaction errors with exponential
 * backoff + jitter. Non-transient errors are rethrown immediately.
 */
const withTransientRetry = async (fn, { attempts = 4, baseDelayMs = 120 } = {}) => {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isTransientRoiError(error) || attempt === attempts - 1) throw error;
      lastError = error;
      const delay = baseDelayMs * (2 ** attempt) + Math.floor(Math.random() * 100);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
};

// Chunk-level retry ceiling for a single investment. Each attempt itself
// retries transient errors a few times, so this is a very generous cap —
// a FAILED row in the report now means a genuinely permanent error, not
// a lost write conflict.
const MANUAL_ROI_MAX_ATTEMPTS_PER_INVESTMENT = 10;

/**
 * Builds the API report object from a persisted RoiRun document.
 * Shape is backward-compatible with the original single-shot response
 * (totalActive/processed/capped/skipped/failed/totalCredited/results/
 * errors), plus new runId/status/progress fields.
 *
 * results[] is only included once the run is COMPLETED — intermediate
 * chunk responses carry counters + progress only (keeps payloads small).
 */
const buildManualRunReport = (run) => {
  const statusOrder = { CREDITED: 0, CAPPED: 1, SKIPPED: 2, FAILED: 3 };
  // A retried investment can appear more than once in the raw array —
  // only the LAST (i.e. final) outcome for each investment is meaningful.
  const byInvestment = new Map();
  for (const entry of run.results) {
    byInvestment.set(String(entry.investmentId), entry);
  }
  const results = [...byInvestment.values()].sort((a, b) => {
    const byStatus = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
    if (byStatus !== 0) return byStatus;
    return String(a.name).localeCompare(String(b.name));
  });

  const done = run.processedIds.length;
  const total = run.investmentIds.length;

  return {
    runId: run.runId,
    status: run.status,
    totalActive: run.totalActive,
    processed: run.counters.processed,
    capped: run.counters.capped,
    skipped: run.counters.skipped,
    failed: run.counters.failed,
    totalCredited: run.counters.totalCredited,
    progress: {
      done,
      total,
      percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 100,
    },
    results: run.status === 'COMPLETED' ? results : [],
    errors: run.errors,
  };
};

/**
 * Processes ROI manually for ALL active investments using a single
 * admin-supplied percentage, in CHUNKS that fit inside one HTTP request.
 *
 * Behaviour (unchanged from the original single-shot version):
 * - Uses the supplied percentage directly (ignores schedule)
 * - Respects the 2X per-investment cap and the global 3X earnings cap
 * - No duplicate same-day block for manual runs
 * - Does NOT modify AUTO schedule configuration
 * - NEVER skips an active investment: cap-limited users get a partial
 *   credit (reported as CAPPED); future-dated investments are credited
 *   immediately
 *
 * Behaviour (new — why it no longer times out):
 * - Run state lives in the RoiRun collection: each call processes a
 *   small time budget of investments, persists progress, returns.
 * - The client keeps calling with the SAME runId until status=COMPLETED.
 * - Progress is persisted AFTER every investment, so a timeout/reload
 *   mid-run loses at most the investment currently in flight — and even
 *   that one cannot double-pay (unique { investment, roiDate } index on
 *   ROIHistory is still the real guard).
 * - A lease prevents two concurrent requests from processing the same
 *   run at once.
 *
 * @param {number} percentage - the ROI percentage to apply
 * @param {Date} [forDate=new Date()]
 * @param {string|null} [runId=null] - client-generated run identifier (ISO
 *   timestamp). When provided it is used as the roiDate for the WHOLE run,
 *   so a retried request re-uses the same { investment, roiDate } key and
 *   the unique index prevents double-crediting users that were already
 *   paid before an interrupted run.
 * @param {Object} [options]
 * @param {number} [options.chunkBudgetMs] - per-request time budget
 * @param {string|null} [options.createdBy] - admin user id starting the run
 * @returns {Promise<Object>} run report (see buildManualRunReport). While
 *   unfinished: status='RUNNING' + progress; on final call status='COMPLETED'
 *   + full results[].
 */
const processManualRoi = async (percentage, forDate = new Date(), runId = null, options = {}) => {
  if (!percentage || percentage <= 0) {
    const error = new Error('ROI percentage must be greater than zero');
    error.statusCode = 400;
    throw error;
  }

  const settings = await SystemSettings.getSettings();

  if (!settings.roiProcessingEnabled) {
    return {
      runId: null,
      status: 'COMPLETED',
      totalActive: 0,
      processed: 0,
      capped: 0,
      skipped: 0,
      failed: 0,
      totalCredited: 0,
      progress: { done: 0, total: 0, percent: 100 },
      results: [],
      errors: [],
      message: 'ROI processing is disabled',
    };
  }

  // Single roiDate for the entire run (NOT midnight-normalized) so repeat
  // manual runs on the same day get a fresh unique { investment, roiDate }
  // key. When runId is supplied (client retry), the SAME timestamp is reused
  // so the unique index makes the retry idempotent instead of double-paying.
  let roiDate = forDate instanceof Date ? forDate : new Date(forDate);
  if (runId) {
    const parsed = new Date(runId);
    if (!isNaN(parsed.getTime())) roiDate = parsed;
  }
  // Legacy callers may omit runId — derive a stable key from roiDate so
  // even they get resumable, idempotent chunks (runId comes back in the
  // response for the next call).
  const runKey = runId || roiDate.toISOString();

  // ---------- SINGLE ACTIVE RUN GUARD ----------
  // Runs abandoned by a crashed/timed-out worker are swept so they can
  // never block a new run.
  await RoiRun.updateMany(
    { status: 'RUNNING', updatedAt: { $lt: new Date(Date.now() - 10 * 60 * 1000) } },
    { $set: { status: 'FAILED', leaseUntil: null, completedAt: new Date() } }
  );

  // Only one manual run may be active at a time. Two concurrent runs
  // (two tabs/devices) double-pay users — each has its own roiDate, so
  // the unique { investment, roiDate } index cannot stop it — and they
  // flood every shared wallet with write conflicts.
  const activeRun = await RoiRun.findOne({
    status: 'RUNNING',
    updatedAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) },
    runId: { $ne: runKey },
  }).sort({ createdAt: -1 });

  if (activeRun) {
    // Same percentage → hand the client the running run's id so both
    // sides converge on ONE run instead of starting a second.
    if (Number(activeRun.percentage) === Number(percentage)) {
      const adopted = buildManualRunReport(activeRun);
      adopted.message = 'Another manual ROI run is already in progress — continuing that run.';
      return adopted;
    }
    const conflictError = new Error(
      `A manual ROI run at ${activeRun.percentage}% is already in progress. Wait for it to finish before starting another.`
    );
    conflictError.statusCode = 409;
    throw conflictError;
  }

  // ---------- CREATE OR LOAD THE RUN ----------
  let run = await RoiRun.findOne({ runId: runKey });

  if (run && Number(run.percentage) !== Number(percentage)) {
    const error = new Error(
      `This run was started at ${run.percentage}% — resume it with the same percentage or start a new run.`
    );
    error.statusCode = 400;
    throw error;
  }

  if (!run) {
    // Snapshot the active set once, in stable order — the chunk cursor
    // walks THIS list so progress is deterministic across requests.
    // INACTIVE/SUSPENDED/DELETED accounts are excluded: they earn no ROI.
    const blockedUserIds = await getBlockedUserIds();
    const activeInvestments = await Investment.find({
      status: 'ACTIVE',
      ...(blockedUserIds.length > 0 && { user: { $nin: blockedUserIds } }),
    }).select('_id');
    try {
      run = await RoiRun.create({
        runId: runKey,
        type: 'MANUAL',
        percentage,
        roiDate,
        status: 'RUNNING',
        totalActive: activeInvestments.length,
        investmentIds: activeInvestments.map((i) => i._id),
        createdBy: options.createdBy || null,
      });
    } catch (error) {
      // Another request created the same run first — load theirs.
      if (error && error.code === 11000) {
        run = await RoiRun.findOne({ runId: runKey });
      } else {
        throw error;
      }
    }
  }

  if (run.status === 'COMPLETED') {
    return buildManualRunReport(run);
  }

  // ---------- CLAIM THE LEASE (one worker at a time) ----------
  // The exact lease timestamp is remembered so renewals/releases can only
  // ever touch OUR lease — a worker that lost the lease must not release
  // the one that took over.
  let myLeaseUntil = new Date(Date.now() + MANUAL_ROI_LEASE_MS);
  const claimed = await RoiRun.findOneAndUpdate(
    {
      runId: runKey,
      status: 'RUNNING',
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: new Date() } }],
    },
    { $set: { leaseUntil: myLeaseUntil } },
    { new: true }
  );

  if (!claimed) {
    // Another request is mid-chunk right now — report its progress; the
    // client will call again (poll) and pick up after it releases.
    const current = (await RoiRun.findOne({ runId: runKey })) || run;
    const busy = buildManualRunReport(current);
    busy.message = 'Another ROI run request is in progress — retry in a moment.';
    return busy;
  }
  run = claimed;

  // Lease fence: renewed before every user group. Renewal matches on OUR
  // exact lease value, so once another worker has taken the run over this
  // worker stops immediately instead of writing the same wallets twice.
  //
  // Two workers must never run renewals concurrently — each would consume
  // the other's lease value and both would conclude they lost it. So a
  // renewal is single-flight (both workers await the same promise) and is
  // skipped entirely if it happened recently.
  let leaseLost = false;
  let leaseRenewal = null;
  let lastLeaseRenewalAt = Date.now();
  const LEASE_RENEW_THROTTLE_MS = 5000;
  const renewLease = () => {
    if (leaseLost) return Promise.resolve(false);
    if (!leaseRenewal) {
      if (Date.now() - lastLeaseRenewalAt < LEASE_RENEW_THROTTLE_MS) {
        return Promise.resolve(true);
      }
      lastLeaseRenewalAt = Date.now();
      leaseRenewal = (async () => {
        try {
          const nextLease = new Date(Date.now() + MANUAL_ROI_LEASE_MS);
          const renewed = await RoiRun.updateOne(
            { runId: runKey, status: 'RUNNING', leaseUntil: myLeaseUntil },
            { $set: { leaseUntil: nextLease } }
          );
          if (!renewed.matchedCount) {
            leaseLost = true;
            return false;
          }
          myLeaseUntil = nextLease;
          return true;
        } catch (error) {
          leaseLost = true;
          return false;
        } finally {
          leaseRenewal = null;
        }
      })();
    }
    return leaseRenewal;
  };

  try {
    // ---------- WHICH INVESTMENTS ARE PENDING? ----------
    const doneSet = new Set(run.processedIds.map((id) => String(id)));
    const pendingIds = run.investmentIds.filter((id) => !doneSet.has(String(id)));

    if (pendingIds.length > 0) {
      const pendingInvestments = await Investment.find({ _id: { $in: pendingIds } });

      // Edge case: investments deleted between run creation and this
      // chunk would otherwise stay "pending" forever and the run could
      // never complete — mark them handled (skipped) immediately.
      const foundIds = new Set(pendingInvestments.map((i) => String(i._id)));
      const missingIds = pendingIds.filter((id) => !foundIds.has(String(id)));
      if (missingIds.length > 0) {
        await RoiRun.updateOne(
          { runId: runKey },
          {
            $addToSet: { processedIds: { $each: missingIds } },
            $inc: { 'counters.skipped': missingIds.length },
          }
        );
      }

      // Resolve display info in a separate query so investment.user stays
      // a plain ObjectId (and is never nulled out for deleted users).
      const userIds = [...new Set(pendingInvestments.map((i) => String(i.user)))];
      const users = userIds.length
        ? await User.find({ _id: { $in: userIds } }, 'name email').lean()
        : [];
      const userMap = new Map(users.map((u) => [u._id.toString(), u]));

      // Group investments per user so one user's investments never run
      // concurrently (they share a single wallet document).
      const groupsByUser = new Map();
      for (const investment of pendingInvestments) {
        const key = String(investment.user);
        if (!groupsByUser.has(key)) groupsByUser.set(key, []);
        groupsByUser.get(key).push(investment);
      }

      const chunkBudgetMs = Number(options.chunkBudgetMs) > 0
        ? Number(options.chunkBudgetMs)
        : MANUAL_ROI_CHUNK_BUDGET_MS;
      const deadline = Date.now() + chunkBudgetMs;
      // Kept low on purpose: parallel transactions that touch the same
      // shared document (a common upline's wallet during profit share)
      // cause write conflicts. Conflicts are retried, but fewer of them
      // keeps the run fast and quiet.
      const CONCURRENCY = 2;

      const processInvestment = async (investment) => {
        const userId = String(investment.user);
        const userDoc = userMap.get(userId) || null;
        const entry = {
          userId,
          name: (userDoc && userDoc.name) || '',
          email: (userDoc && userDoc.email) || '',
          investmentId: investment._id.toString(),
          amount: investment.originalAmount,
          credited: 0,
          status: 'SKIPPED',
          reason: '',
        };

        let hardFailure = false;
        try {
          // Transient write conflicts (shared upline wallet, overlapping
          // worker) are retried here — they are not real failures.
          const outcome = await withTransientRetry(() =>
            processManualInvestmentRoi(investment, percentage, run.roiDate, settings)
          );
          entry.credited = roundToTwoDecimals(outcome.appliedRoiAmount || 0);
          entry.status = outcome.status;
          entry.reason = outcome.reason || '';

          if (outcome.status === 'CREDITED' || outcome.status === 'CAPPED') {
            // Paid = actually credited (>0). CAPPED covers partial credits AND
            // cap-full-with-nothing-left — both are holds, never "skipped".
            if (entry.credited > 0) {
              entry._incProcessed = 1;
              entry._incTotalCredited = entry.credited;
            }
            if (outcome.status === 'CAPPED') entry._incCapped = 1;
          } else {
            entry._incSkipped = 1;
          }
        } catch (error) {
          entry.status = 'FAILED';
          entry.reason = error.message;
          hardFailure = true;
        }

        // ---------- STILL FAILING? KEEP IT PENDING FOR THE NEXT CHUNK ----------
        // A failed investment must never be marked "done" — that is exactly
        // how users silently lost their ROI. Count the attempt; unless this
        // was the last allowed one, leave the investment pending so the next
        // chunk retries it (the run cannot complete while anything is pending).
        if (hardFailure) {
          let attemptNumber = 1;
          try {
            const withAttempt = await RoiRun.findOneAndUpdate(
              { runId: runKey },
              { $inc: { [`attempts.${entry.investmentId}`]: 1 } },
              { new: true }
            );
            attemptNumber =
              (withAttempt && withAttempt.attempts && withAttempt.attempts[entry.investmentId]) || 1;
          } catch (persistError) {
            console.error('[RoiRun] attempt counter failed:', persistError.message);
          }

          if (attemptNumber < MANUAL_ROI_MAX_ATTEMPTS_PER_INVESTMENT) {
            console.error(
              `[ManualROI] ${entry.investmentId} failed (attempt ${attemptNumber}), will retry in next chunk: ${entry.reason}`
            );
            return;
          }
        }

        // ---------- PERSIST PROGRESS IMMEDIATELY ----------
        // Crash/timeout-safe: everything credited so far stays credited,
        // and a resume picks up exactly at the next investment.
        const update = {
          $addToSet: { processedIds: investment._id },
          $push: {
            // $slice caps the array at the DB level — updateOne bypasses
            // schema validation, so the model's pre-validate cap alone
            // would not apply here.
            results: {
              $each: [{
                userId: entry.userId,
                name: entry.name,
                email: entry.email,
                investmentId: entry.investmentId,
                amount: entry.amount,
                credited: entry.credited,
                status: entry.status,
                reason: entry.reason,
              }],
              $slice: -500,
            },
          },
          $inc: { 'counters.totalCredited': entry._incTotalCredited || 0 },
        };
        if (entry._incProcessed) update.$inc['counters.processed'] = entry._incProcessed;
        if (entry._incCapped) update.$inc['counters.capped'] = entry._incCapped;
        if (entry._incSkipped) update.$inc['counters.skipped'] = entry._incSkipped;
        if (entry.status === 'FAILED') {
          update.$inc['counters.failed'] = 1;
          update.$push.errors = {
            $each: [{
              investmentId: entry.investmentId,
              userId: entry.userId,
              message: entry.reason,
            }],
            $slice: -500,
          };
        }

        try {
          await RoiRun.updateOne({ runId: runKey }, update);
        } catch (persistError) {
          // Never fail an already-credited investment because bookkeeping
          // failed — the unique index still guards against double-pay on
          // the next resume (this entry will be retried and report as
          // "Already credited in this run (retry)").
          console.error('[RoiRun] progress persist failed:', persistError.message);
        }
      };

      // Worker pool: a few users at a time, investments of each user
      // sequential. Stops launching new work once the time budget is used —
      // but ALWAYS completes at least one investment per chunk so a run can
      // never stall at 0% progress (guarantees forward progress on resume).
      const userGroups = [...groupsByUser.values()];
      let cursor = 0;
      let processedThisChunk = 0;
      const workerCount = Math.max(1, Math.min(CONCURRENCY, userGroups.length));
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < userGroups.length) {
          if (leaseLost) break;
          if (Date.now() >= deadline && processedThisChunk > 0) break;
          const group = userGroups[cursor];
          cursor += 1;
          if (!(await renewLease())) break;
          for (const investment of group) {
            if (leaseLost) break;
            if (Date.now() >= deadline && processedThisChunk > 0) break;
            await processInvestment(investment);
            processedThisChunk += 1;
          }
        }
      });
      await Promise.all(workers);
    }

    // ---------- FINISH OR RELEASE ----------
    // If the lease was lost mid-chunk another worker owns the run now:
    // don't touch its state, just report the latest progress.
    const fresh = (await RoiRun.findOne({ runId: runKey })) || run;

    if (leaseLost) {
      fresh.leaseUntil = null;
      return buildManualRunReport(fresh);
    }

    const stillPending = fresh.processedIds.length < fresh.investmentIds.length;

    if (!stillPending) {
      await RoiRun.updateOne(
        { runId: runKey, status: 'RUNNING', leaseUntil: myLeaseUntil },
        { $set: { status: 'COMPLETED', completedAt: new Date(), leaseUntil: null } }
      );
      fresh.status = 'COMPLETED';
      fresh.completedAt = new Date();
    } else {
      // Release the lease so the next client call can immediately take
      // the following chunk.
      await RoiRun.updateOne(
        { runId: runKey, leaseUntil: myLeaseUntil },
        { $set: { leaseUntil: null } }
      );
    }
    fresh.leaseUntil = null;

    return buildManualRunReport(fresh);
  } finally {
    // Always release OUR lease on the way out — the chunk above either
    // finished the run or released it explicitly; this is a safety net
    // for thrown errors so a resume is never blocked for 30s. Matching
    // the exact value means a takeover worker's lease is never freed.
    await RoiRun.updateOne(
      { runId: runKey, leaseUntil: myLeaseUntil },
      { $set: { leaseUntil: null } }
    ).catch(() => {});
  }
};

/**
 * Fetches the current state/report of a manual ROI run by runId.
 * Used by the client to resume after a reload or to collect the final
 * report of a run it lost the last response of.
 *
 * @param {string} runId
 * @returns {Promise<Object|null>} report or null when the run doesn't exist
 */
const getRoiRun = async (runId) => {
  if (!runId) return null;
  const run = await RoiRun.findOne({ runId: String(runId) });
  return run ? buildManualRunReport(run) : null;
};

/**
 * Processes manual ROI for a single investment using a fixed percentage.
 * Uses the same 2X and 3X cap logic as automatic processing, but takes
 * the percentage directly from the admin instead of from the schedule.
 *
 * @param {Object} investment - Investment document (must be ACTIVE)
 * @param {number} percentage - the admin-supplied ROI percentage
 * @param {Date} roiDate - the run timestamp used as the ROI date
 * @param {Object} settings - SystemSettings document
 * @returns {Promise<{ status: 'CREDITED'|'CAPPED'|'SKIPPED', reason: string, appliedRoiAmount: number }>}
 */
const processManualInvestmentRoi = async (investment, percentage, roiDate, settings) => {
  if (investment.status !== 'ACTIVE') {
    return { status: 'SKIPPED', reason: 'Investment is not ACTIVE', appliedRoiAmount: 0 };
  }

  // INACTIVE/SUSPENDED/DELETED accounts never earn ROI — reported as an
  // explicit skip so manual run totals stay accurate.
  let blockedStatus = await getBlockedStatusOf(investment.user);
  if (blockedStatus) {
    return { status: 'SKIPPED', reason: `Account ${blockedStatus}`, appliedRoiAmount: 0 };
  }

  // NOTE: no pre-cap skip and no future-start skip here — manual ROI must
  // never skip an active investment. Cap-full users get a partial credit of
  // whatever remains (possibly 0 → reported as CAPPED, never SKIPPED), and
  // future-dated investments are credited immediately on admin request.

  // Never round down to zero — guarantee at least the minimum unit so no
  // active investment can be skipped for amount reasons.
  let rawRoiAmount = roundToTwoDecimals((investment.originalAmount * percentage) / 100);
  if (!(rawRoiAmount > 0)) {
    rawRoiAmount = 0.01;
  }

  const session = await mongoose.startSession();

  try {
    let result = null;
    let heldReason = null;
    let blockedHold = false;

    await session.withTransaction(async () => {
      const freshInvestment = await Investment.findById(investment._id).session(session);
      if (!freshInvestment) {
        heldReason = 'Investment was removed during this run';
        return;
      }
      if (freshInvestment.status !== 'ACTIVE') {
        // Paused mid-run by the 2X/3X cap (pauseAllActive) — reported as
        // CAPPED, never SKIPPED.
        heldReason = 'Paused during this run — 2X/3X cap reached';
        return;
      }

      // Re-check owner status inside the transaction — the account may
      // have been deactivated/suspended/deleted between the fetch and now.
      const ownerBlockedStatus = await getBlockedStatusOf(freshInvestment.user);
      if (ownerBlockedStatus) {
        blockedHold = true;
        blockedStatus = ownerBlockedStatus;
        return;
      }

      let wallet = await Wallet.findOne({ user: freshInvestment.user }).session(session);
      if (!wallet) {
        const created = await Wallet.create([{ user: freshInvestment.user }], { session });
        wallet = created[0];
      }

      // Global 2X cap enforcement.
      // When the wallet's investment base is 0/missing (stale data), the cap
      // cannot be evaluated — pay the full amount instead of blocking the
      // payment (mirrors the 3X logic below, which only applies for base > 0).
      const investedBase2x = wallet.totalInvestmentAmount || 0;
      const totalMaxReturn = roundToTwoDecimals(investedBase2x * 2);
      const previousTotalReturned = wallet.totalRoiEarned || 0;
      const remainingBeforeThisRoi = roundToTwoDecimals(totalMaxReturn - previousTotalReturned);

      let appliedRoiAmount = rawRoiAmount;
      let status = 'SUCCESS';

      if (investedBase2x > 0) {
        if (rawRoiAmount > remainingBeforeThisRoi && remainingBeforeThisRoi > 0) {
          appliedRoiAmount = remainingBeforeThisRoi;
          status = 'CAPPED';
        } else if (remainingBeforeThisRoi <= 0) {
          appliedRoiAmount = 0;
          status = 'CAPPED';
        }
      }

      appliedRoiAmount = roundToTwoDecimals(Math.max(0, appliedRoiAmount));

      // 3X cap enforcement — base = total lifetime investment (all statuses)
      const ownInvestment = wallet.totalLifetimeInvestment || wallet.totalInvestmentAmount || 0;
      const currentEligibleEarnings = wallet.totalEligibleEarnings || 0;
      const cap3x = roundToTwoDecimals(ownInvestment * 3);

      let finalAppliedRoi = appliedRoiAmount;

      if (ownInvestment > 0 && appliedRoiAmount > 0) {
        const remaining3x = roundToTwoDecimals(Math.max(0, cap3x - currentEligibleEarnings));
        if (remaining3x <= 0) {
          finalAppliedRoi = 0;
        } else if (appliedRoiAmount > remaining3x) {
          finalAppliedRoi = remaining3x;
        }
      }

      finalAppliedRoi = roundToTwoDecimals(Math.max(0, finalAppliedRoi));

      // If nothing to distribute — ROI cap hit, pause ALL active investments.
      // Reported as CAPPED (not skipped) so manual runs never show a skip.
      if (finalAppliedRoi <= 0) {
        await pauseAllActive(freshInvestment.user, session);
        heldReason = '2X/3X cap reached — no amount remaining (investments paused)';
        return;
      }

      const newTotalReturned = roundToTwoDecimals(previousTotalReturned + finalAppliedRoi);
      const newRemainingReturn = roundToTwoDecimals(Math.max(0, totalMaxReturn - newTotalReturned));

      freshInvestment.totalRoiEarned = roundToTwoDecimals(freshInvestment.totalRoiEarned + finalAppliedRoi);
      freshInvestment.totalReturned = roundToTwoDecimals(freshInvestment.totalReturned + finalAppliedRoi);

      await freshInvestment.save({ session });

      wallet.totalRoiEarned = roundToTwoDecimals((wallet.totalRoiEarned || 0) + finalAppliedRoi);
      wallet.totalReturned = roundToTwoDecimals((wallet.totalReturned || 0) + finalAppliedRoi);
      wallet.totalEligibleEarnings = roundToTwoDecimals((wallet.totalEligibleEarnings || 0) + finalAppliedRoi);

      // Detect 2X cycle completion at wallet level
      const walletTotalMaxReturn2 = wallet.totalMaxReturn || 0;
      const walletReturnedBefore2 = wallet.totalReturned - finalAppliedRoi;
      if (walletTotalMaxReturn2 > 0 && finalAppliedRoi > 0) {
        const wasBelow2 = walletReturnedBefore2 < walletTotalMaxReturn2;
        const isAtOrAbove2 = wallet.totalReturned >= walletTotalMaxReturn2;
        if (wasBelow2 && isAtOrAbove2) {
          wallet.cycle2xCompletions = (wallet.cycle2xCompletions || 0) + 1;
        }
      }

      await wallet.save({ session });

      // After this credit, if either 2X or 3X cap is now full → pause ALL
      // active investments
      if (getCapStatus(wallet)) {
        await pauseAllActive(freshInvestment.user, session);
      }

      const records = await ROIHistory.create(
        [
          {
            user: freshInvestment.user,
            investment: freshInvestment._id,
            roiPercentage: percentage,
            roiAmount: finalAppliedRoi,
            originalInvestmentAmount: freshInvestment.originalAmount,
            previousTotalReturned,
            newTotalReturned,
            remainingReturn: newRemainingReturn,
            roiDate,
            roiDay: 'manual',
            roiMode: freshInvestment.roiMode || settings.roiMode,
            transactionType: 'ROI',
            status,
          },
        ],
        { session }
      );

      const createdRecord = records[0];

      if (finalAppliedRoi > 0) {
        await walletService.adjustWalletBalance({
          userId: freshInvestment.user,
          balanceField: 'roiBalance',
          amount: finalAppliedRoi,
          type: 'ROI',
          investmentId: freshInvestment._id,
          description: `Manual ROI credit (${percentage}%) for investment on ${roiDate.toISOString().split('T')[0]}`,
          reference: createdRecord._id.toString(),
          createdBy: null,
          session,
        });

        // Distribute profit share from ROI to uplines.
        // Pass this run's settings so the whole manual run doesn't
        // re-fetch (and possibly re-save) SystemSettings per investment.
        await bonusService.creditProfitShareFromRoi(
          freshInvestment.user,
          finalAppliedRoi,
          session,
          freshInvestment._id,
          settings
        );
      }

      const isPartial = finalAppliedRoi < rawRoiAmount;
      result = {
        appliedRoiAmount: finalAppliedRoi,
        status: isPartial ? 'CAPPED' : 'CREDITED',
        reason: isPartial ? 'Partial credit — 2X/3X cap limit reached' : '',
      };
    });

    if (result) return result;

    // INACTIVE/SUSPENDED/DELETED account — reported as an explicit skip,
    // never a cap hold.
    if (blockedHold) {
      return { status: 'SKIPPED', reason: `Account ${blockedStatus || 'blocked'}`, appliedRoiAmount: 0 };
    }

    // Nothing was credited in this attempt — always a cap/removal hold,
    // never a skip.
    return {
      status: 'CAPPED',
      reason: heldReason || '2X/3X cap reached — no amount remaining',
      appliedRoiAmount: 0,
    };
  } catch (error) {
    if (error.code === 11000) {
      // Duplicate { investment, roiDate }: this investment was already paid
      // in this same run (e.g. a retry after a timeout). Surface the
      // previously credited amount as a success — never a skip, never a
      // double payment.
      //
      // The lookup may briefly return null if the winning transaction is
      // still committing (race), so retry a few times before giving up.
      let existing = null;
      for (let attempt = 0; attempt < 3 && !existing; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        existing = await ROIHistory.findOne({ investment: investment._id, roiDate }).lean();
      }
      if (existing) {
        const creditedAmount = roundToTwoDecimals(existing.roiAmount || 0);
        return {
          status: creditedAmount >= rawRoiAmount ? 'CREDITED' : 'CAPPED',
          reason: 'Already credited in this run (retry) — not paid twice',
          appliedRoiAmount: creditedAmount,
        };
      }
      // Duplicate key from anything else — surface as FAILED (retryable),
      // never silently swallowed.
      throw error;
    }
    throw error;
  } finally {
    session.endSession();
  }
};

module.exports = {
  processInvestmentRoi,
  processAllActiveInvestments,
  processManualRoi,
  getRoiRun,
  getInvestmentRoiHistory,
  getUserRoiHistory,
  getApplicableRoiPercentage,
  roundToTwoDecimals,
  normalizeToMidnightUTC,
};