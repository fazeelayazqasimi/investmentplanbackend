const User = require('../models/User');

/**
 * Account statuses that must never receive any income:
 * ROI, profit share, direct/level income or pending-commission releases.
 *
 * INACTIVE  - deactivated by admin
 * SUSPENDED - suspended by admin (until an optional suspendedUntil date)
 * DELETED   - soft deleted
 */
const BLOCKED_STATUSES = ['INACTIVE', 'SUSPENDED', 'DELETED'];

/**
 * Mongo filter for accounts that are currently blocked from earning.
 *
 * A suspension with an expired suspendedUntil date is treated as eligible
 * again (the auth middleware reactivates it on next login) so the daily ROI
 * job never has to wait for the user to log in.
 */
const blockedStatusQuery = (now = new Date()) => ({
  $or: [
    { accountStatus: { $in: ['INACTIVE', 'DELETED'] } },
    { accountStatus: 'SUSPENDED', suspendedUntil: null },
    { accountStatus: 'SUSPENDED', suspendedUntil: { $gt: now } },
  ],
});

/**
 * All user IDs that must not receive income right now.
 */
const getBlockedUserIds = async (now = new Date()) => {
  const blocked = await User.find(blockedStatusQuery(now)).select('_id').lean();
  return blocked.map((u) => u._id);
};

/**
 * True when the given user id belongs to a blocked account.
 */
const isBlockedUser = async (userId, now = new Date()) => {
  if (!userId) return true;
  const doc = await User.findOne({ _id: userId, ...blockedStatusQuery(now) })
    .select('_id')
    .lean();
  return !!doc;
};

/**
 * Returns the blocking status of a user id, or null when the account
 * is eligible to earn. An expired suspension returns null.
 */
const getBlockedStatusOf = async (userId, now = new Date()) => {
  if (!userId) return 'UNKNOWN';
  const user = await User.findOne({ _id: userId }).select('accountStatus suspendedUntil').lean();
  if (!user) return 'UNKNOWN';
  return isBlockedUserDoc(user, now) ? user.accountStatus : null;
};

/**
 * True when the given user document belongs to a blocked account.
 * Non-expired suspensions and INACTIVE/DELETED accounts are blocked.
 */
const isBlockedUserDoc = (user, now = new Date()) => {
  if (!user) return true;
  const status = user.accountStatus;
  if (status === 'INACTIVE' || status === 'DELETED') return true;
  if (status === 'SUSPENDED') {
    const until = user.suspendedUntil;
    if (until && new Date(until) <= now) return false;
    return true;
  }
  return false;
};

module.exports = {
  BLOCKED_STATUSES,
  blockedStatusQuery,
  getBlockedUserIds,
  isBlockedUser,
  isBlockedUserDoc,
  getBlockedStatusOf,
};
