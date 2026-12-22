import { asyncHandler } from '../utils/asyncHandler.js';
import User from '../models/User.js';

// What the admin panel shows for a buyer — never the password or OTP fields.
const USER_FIELDS =
  'name email phone emailVerified avatarUrl createdAt buybacks buybackDate buybackAmount';

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A buyer's saved buybacks (soonest first), falling back to the legacy
// single-entry fields for accounts saved before multi-buyback support.
function buybacksOf(user) {
  const entries = user.buybacks?.length
    ? user.buybacks
    : user.buybackDate
      ? [{ date: user.buybackDate, amount: user.buybackAmount || 0 }]
      : [];
  return [...entries].sort((a, b) => new Date(a.date) - new Date(b.date));
}

// Swaps the raw buyback fields for one normalized `buybacks` list.
function toAdminUser(user) {
  const { buybackDate, buybackAmount, ...rest } = user;
  return { ...rest, buybacks: buybacksOf(user) };
}

// GET /api/admin/users?search=&verified=true|false
// Newest signups first. Upcoming vs past buybacks is decided by the admin
// panel, using the admin's local "today" (the app saves dates as local midnight).
export const adminListUsers = asyncHandler(async (req, res) => {
  const filter = {};
  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  if (req.query.verified === 'true') filter.emailVerified = true;
  if (req.query.verified === 'false') filter.emailVerified = { $ne: true };

  const users = await User.find(filter).select(USER_FIELDS).sort({ createdAt: -1 }).lean();
  res.json({ users: users.map(toAdminUser) });
});

// GET /api/admin/buybacks
// Every saved buyback across all buyers, one row per entry, soonest first.
export const adminListBuybacks = asyncHandler(async (req, res) => {
  const users = await User.find({
    $or: [{ 'buybacks.0': { $exists: true } }, { buybackDate: { $ne: null } }],
  })
    .select(USER_FIELDS)
    .lean();

  const buybacks = users
    .flatMap((u) => {
      const { buybacks: entries, ...user } = toAdminUser(u);
      return entries.map((b, i) => ({
        _id: b._id || `${u._id}-${i}`,
        date: b.date,
        amount: b.amount,
        user,
      }));
    })
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  res.json({ buybacks });
});
