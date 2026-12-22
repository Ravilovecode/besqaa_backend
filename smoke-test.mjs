/**
 * End-to-end smoke test against an in-memory MongoDB.
 * Exercises the whole pipeline: admin login → category → product →
 * user register → browse → cart → order → besqaa query.
 *
 *   node smoke-test.mjs
 */
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
process.env.MONGO_URI = mongod.getUri('besqaa_test');
process.env.JWT_SECRET = 'test_secret';
process.env.NODE_ENV = 'test';
process.env.PORT = '5099';
process.env.SEED_ADMIN_EMAIL = 'admin@besqaa.in';
process.env.SEED_ADMIN_PASSWORD = 'Admin@12345';

const { connectDB } = await import('./src/config/db.js');
const app = (await import('./src/app.js')).default;
const Admin = (await import('./src/models/Admin.js')).default;

await connectDB();

const server = app.listen(5099);
const base = 'http://localhost:5099/api';

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✅ ${name}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${name}`);
  }
}

async function j(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Multipart upload of an in-memory PNG, like the app/admin image pickers.
async function upload(path, field, buffer, token) {
  const form = new FormData();
  form.append(field, new Blob([buffer], { type: 'image/png' }), 'test.png');
  const res = await fetch(base + path, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

try {
  console.log('\n▶ Health');
  const health = await j('GET', '/health');
  check('health returns ok', health.data.status === 'ok');

  console.log('\n▶ Admin auth');
  await Admin.create({ name: 'Admin', email: 'admin@besqaa.in', password: 'Admin@12345' });
  const adminLogin = await j('POST', '/admin/auth/login', {
    body: { email: 'admin@besqaa.in', password: 'Admin@12345' },
  });
  check('admin login returns token', !!adminLogin.data.token);
  const adminToken = adminLogin.data.token;

  console.log('\n▶ Category (admin creates → app reads)');
  const cat = await j('POST', '/categories', {
    token: adminToken,
    body: { name: 'Televisions', description: 'Smart TVs' },
  });
  check('category created', cat.status === 201 && cat.data.category.slug === 'televisions');
  const catId = cat.data.category._id;

  const catList = await j('GET', '/categories');
  check('category visible publicly', catList.data.categories.some((c) => c._id === catId));

  console.log('\n▶ Product (admin lists → auto-shows in app)');
  const prod = await j('POST', '/products', {
    token: adminToken,
    body: {
      name: '55" 4K Smart TV',
      category: catId,
      price: 54990,
      compareAtPrice: 66990,
      stock: 10,
      isDeal: true,
      isRecommended: true,
      specs: [{ label: 'Display', value: '55" UHD 4K' }],
    },
  });
  check('product created', prod.status === 201);
  check('discountPercent computed', prod.data.product.discountPercent === 18);
  const prodId = prod.data.product._id;

  const publicProducts = await j('GET', '/products?deal=true');
  check('product shows in app deals', publicProducts.data.products.some((p) => p._id === prodId));

  console.log('\n▶ Product creation blocked without admin token');
  const noAuth = await j('POST', '/products', {
    body: { name: 'x', category: catId, price: 1 },
  });
  check('unauthenticated product create rejected', noAuth.status === 401 || noAuth.status === 403);

  console.log('\n▶ Buyer register (email required, phone optional) + email OTP verify');
  const noEmail = await j('POST', '/auth/register', {
    body: { name: 'No Email', phone: '+919811111111', password: 'secret123' },
  });
  check('register without email rejected', noEmail.status === 400);

  const reg = await j('POST', '/auth/register', {
    body: {
      name: 'Ravi Sharma',
      email: 'ravi@anandtraders.in',
      phone: '+919876543210',
      password: 'secret123',
    },
  });
  check('register returns pending verification', reg.status === 201 && reg.data.requiresVerification);
  check('dev email OTP returned outside production', !!reg.data.devOtps?.email);
  check('no phone OTP issued', !reg.data.devOtps?.phone);

  const dupPhone = await j('POST', '/auth/register', {
    body: { name: 'Dup', email: 'dup@anandtraders.in', phone: '+919876543210', password: 'secret123' },
  });
  check('duplicate phone rejected', dupPhone.status === 400);

  // Two phone-less signups must not collide on the (absent) phone.
  const noPhone1 = await j('POST', '/auth/register', {
    body: { name: 'No Phone 1', email: 'nophone1@anandtraders.in', password: 'secret123' },
  });
  const noPhone2 = await j('POST', '/auth/register', {
    body: { name: 'No Phone 2', email: 'nophone2@anandtraders.in', password: 'secret123' },
  });
  check('register without phone allowed (twice)', noPhone1.status === 201 && noPhone2.status === 201);

  const badOtp = await j('POST', '/auth/verify-otp', {
    body: { pendingId: reg.data.pendingId, emailOtp: '000000' },
  });
  check('wrong OTP rejected', badOtp.status === 400);

  const verify = await j('POST', '/auth/verify-otp', {
    body: { pendingId: reg.data.pendingId, emailOtp: reg.data.devOtps.email },
  });
  check('email OTP verifies + returns token', !!verify.data.token);
  check('emailVerified set', verify.data.user.emailVerified === true);
  const userToken = verify.data.token;

  const unverifiedLogin = await j('POST', '/auth/login', {
    body: { email: 'nophone1@anandtraders.in', password: 'secret123' },
  });
  check(
    'unverified login asks for email OTP',
    unverifiedLogin.status === 403 && unverifiedLogin.data.requiresVerification && !!unverifiedLogin.data.devOtps?.email
  );

  console.log('\n▶ Buyback');
  const buyback = await j('PUT', '/auth/me/buyback', {
    token: userToken,
    body: { date: '2026-08-15', amount: 25000 },
  });
  check('buyback saved', buyback.data.user?.buybackAmount === 25000);

  console.log('\n▶ Admin: users & buybacks');
  const adminUsers = await j('GET', '/admin/users', { token: adminToken });
  const listed = adminUsers.data.users || [];
  check('admin lists signed-up users', adminUsers.status === 200 && listed.length === 3);
  check(
    'newest signup first',
    listed.every((u, i) => i === 0 || new Date(listed[i - 1].createdAt) >= new Date(u.createdAt))
  );
  check(
    'no password or OTP fields exposed',
    listed.every((u) => !('password' in u) && !('emailOtp' in u) && !('otpExpiresAt' in u))
  );
  const searched = await j('GET', '/admin/users?search=anandtraders.in&verified=true', { token: adminToken });
  check(
    'search + verified filter',
    searched.data.users?.length === 1 && searched.data.users[0].email === 'ravi@anandtraders.in'
  );
  const unverifiedUsers = await j('GET', '/admin/users?verified=false', { token: adminToken });
  check(
    'unverified filter',
    unverifiedUsers.data.users?.length === 2 && unverifiedUsers.data.users.every((u) => !u.emailVerified)
  );
  await j('PUT', '/auth/me/buyback', {
    token: userToken,
    body: { buybacks: [{ date: '2027-03-01', amount: 5000 }, { date: '2026-01-10', amount: 12000 }] },
  });
  // Legacy single-entry fields only (accounts saved before multi-buyback support).
  const User = (await import('./src/models/User.js')).default;
  await User.updateOne(
    { email: 'nophone2@anandtraders.in' },
    { buybackDate: new Date('2026-05-05'), buybackAmount: 7000 }
  );
  const adminBuybacks = await j('GET', '/admin/buybacks', { token: adminToken });
  const rows = adminBuybacks.data.buybacks || [];
  check(
    'admin sees every buyback, soonest first, with buyer details',
    rows.length === 3 &&
      rows.map((b) => b.amount).join() === '12000,7000,5000' &&
      rows[0].user.email === 'ravi@anandtraders.in' &&
      rows[1].user.email === 'nophone2@anandtraders.in'
  );
  check(
    'user list carries normalized buybacks',
    (await j('GET', '/admin/users?search=nophone2', { token: adminToken })).data.users?.[0]?.buybacks?.[0]
      ?.amount === 7000
  );
  const asBuyer = await j('GET', '/admin/users', { token: userToken });
  check('buyer token cannot list users', asBuyer.status === 401 || asBuyer.status === 403);

  console.log('\n▶ Images (stored in MongoDB)');
  const sharp = (await import('sharp')).default;
  const bigPng = await sharp({
    create: { width: 1600, height: 1200, channels: 3, background: '#3366ff' },
  })
    .png()
    .toBuffer();

  const av1 = await upload('/auth/me/avatar', 'avatar', bigPng, userToken);
  const firstAvatarUrl = av1.data.user?.avatarUrl || '';
  check('avatar upload returns an /api/images URL', av1.status === 200 && firstAvatarUrl.includes('/api/images/'));
  const avRes = await fetch(firstAvatarUrl);
  const avMeta = await sharp(Buffer.from(await avRes.arrayBuffer())).metadata();
  check(
    'avatar served as WebP, shrunk to 512px',
    avRes.status === 200 && avRes.headers.get('content-type') === 'image/webp' && Math.max(avMeta.width, avMeta.height) === 512
  );
  const av2 = await upload('/auth/me/avatar', 'avatar', bigPng, userToken);
  const avatarUrl = av2.data.user?.avatarUrl || '';
  check('replacing the avatar deletes the old image', av2.status === 200 && (await fetch(firstAvatarUrl)).status === 404);

  const proofUpload = await upload('/upload/payment-proof', 'proof', bigPng, userToken);
  check('payment screenshot stored', proofUpload.status === 201 && (await fetch(proofUpload.data.url)).status === 200);
  const productUpload = await upload('/upload', 'images', bigPng, adminToken);
  check(
    'admin product image stored',
    productUpload.status === 201 && productUpload.data.urls?.length === 1 && (await fetch(productUpload.data.urls[0])).status === 200
  );
  const corrupt = await upload('/upload/payment-proof', 'proof', Buffer.from('not an image'), userToken);
  check('corrupt image rejected', corrupt.status === 400);
  check('unknown image key returns 404', (await fetch(`${base}/images/doesNotExist123`)).status === 404);

  console.log('\n▶ Cart + order');

  const addCart = await j('POST', '/cart/items', {
    token: userToken,
    body: { productId: prodId, quantity: 2 },
  });
  check('item added to cart', addCart.data.summary.count === 2);
  check('cart subtotal correct', addCart.data.summary.subtotal === 54990 * 2);
  check('cart GST is 18%', addCart.data.summary.gst === Math.round(54990 * 2 * 0.18));

  const order = await j('POST', '/orders', {
    token: userToken,
    body: {
      shippingAddress: { line1: '12 MG Road', city: 'Pune', state: 'MH', pincode: '411001' },
      paymentMethod: 'cod',
    },
  });
  check('order placed', order.status === 201 && order.data.order.orderNumber?.startsWith('BSQ-'));

  const myOrders = await j('GET', '/orders', { token: userToken });
  check('order appears in my orders', myOrders.data.orders.length === 1);

  const emptyCart = await j('GET', '/cart', { token: userToken });
  check('cart cleared after order', emptyCart.data.summary.count === 0);

  console.log('\n▶ Online payment flow (screenshot required, admin verifies → email)');
  await j('POST', '/cart/items', { token: userToken, body: { productId: prodId, quantity: 1 } });
  const noProof = await j('POST', '/orders', {
    token: userToken,
    body: {
      shippingAddress: { line1: '12 MG Road', city: 'Pune', state: 'MH', pincode: '411001' },
      paymentMethod: 'online',
    },
  });
  check('online order without screenshot rejected', noProof.status === 400);

  const withProof = await j('POST', '/orders', {
    token: userToken,
    body: {
      shippingAddress: { line1: '12 MG Road', city: 'Pune', state: 'MH', pincode: '411001' },
      paymentMethod: 'online',
      paymentProofUrl: 'https://example.com/proof.png',
    },
  });
  check('online order with screenshot placed', withProof.status === 201);
  check('proof stored on order', withProof.data.order.paymentProofUrl.includes('proof.png'));

  const confirmed = await j('PUT', `/admin/orders/${withProof.data.order._id}`, {
    token: adminToken,
    body: { status: 'confirmed', paymentStatus: 'paid' },
  });
  check('admin confirmed order + payment', confirmed.data.order.status === 'confirmed' && confirmed.data.order.paymentStatus === 'paid');
  check('confirmation email dispatched once', !!confirmed.data.order.confirmationEmailSentAt);

  console.log('\n▶ Besqaa Query (replaces scanner)');
  const query = await j('POST', '/queries', {
    token: userToken,
    body: { subject: 'Need 50 LED bulbs', message: '9W, warm white', category: catId, quantity: 50 },
  });
  check('query submitted', query.status === 201);

  const adminQueries = await j('GET', '/admin/queries', { token: adminToken });
  check('admin sees the query', adminQueries.data.queries.length === 1);

  console.log('\n▶ Account deletion (Play Store requirement)');
  const wrongPw = await j('DELETE', '/auth/me', { token: userToken, body: { password: 'nope' } });
  check('delete with wrong password rejected', wrongPw.status === 401);
  const del = await j('DELETE', '/auth/me', { token: userToken, body: { password: 'secret123' } });
  check('account deleted', del.status === 200);
  const afterMe = await j('GET', '/auth/me', { token: userToken });
  check('old token no longer works', afterMe.status === 401);
  const afterLogin = await j('POST', '/auth/login', {
    body: { email: 'ravi@anandtraders.in', password: 'secret123' },
  });
  check('cannot log in after deletion', afterLogin.status === 401);
  const ordersAfter = await j('GET', '/admin/orders', { token: adminToken });
  check(
    'orders kept for records, unlinked from the account',
    ordersAfter.data.orders.length === 2 && ordersAfter.data.orders.every((o) => !o.user)
  );
  const queriesAfter = await j('GET', '/admin/queries', { token: adminToken });
  check("user's queries removed", queriesAfter.data.queries.length === 0);
  check('profile photo removed with the account', (await fetch(avatarUrl)).status === 404);

  console.log(`\n──────────────\n${pass} passed, ${fail} failed\n`);
} catch (err) {
  console.error('Smoke test crashed:', err);
  fail += 1;
} finally {
  server.close();
  const mongoose = (await import('mongoose')).default;
  await mongoose.disconnect();
  await mongod.stop();
  process.exit(fail === 0 ? 0 : 1);
}
