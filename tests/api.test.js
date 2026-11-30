/**
 * Tests d'intégration de l'API sur une base MongoDB en mémoire.
 * Lancer avec : npm test
 */

// Ne jamais charger le vrai .env pendant les tests (identifiants de production)
jest.mock('dotenv', () => ({ config: () => ({}) }));

const crypto = require('crypto');
const request = require('supertest');
const helpers = require('./helpers/testApp');

let app, User, Donation, Payment;
let moneyFusionService, geniusPayService, paydunyaService, paymentService, completion, recurring, websocketService;

// Réponses simulées des fournisseurs
const providers = {
  moneyFusionConfirmed: true,   // réponse de confirmPaid (validation des webhooks)
  moneyFusionStatut: 'paid',    // statut renvoyé par l'API de vérification ('THROW' = injoignable)
  paydunyaStatus: 'completed',
  paypalOrderStatus: 'COMPLETED'
};

const silence = () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
};

beforeAll(async () => {
  silence();
  ({ app, User, Donation, Payment } = await helpers.start());

  moneyFusionService = require('../services/moneyFusionService');
  geniusPayService = require('../services/geniusPayService');
  paydunyaService = require('../services/paydunyaService');
  paymentService = require('../services/paymentService');
  completion = require('../services/paymentCompletionService');
  recurring = require('../services/recurringDonationService');
  websocketService = require('../services/websocketService');

  moneyFusionService.retryDelay = 1;
  moneyFusionService.confirmPaid = async () => ({
    confirmed: providers.moneyFusionConfirmed,
    statut: providers.moneyFusionConfirmed ? 'paid' : 'pending',
    data: {}
  });
  // Le service interroge MoneyFusion via fetchPaymentStatus (plus via le SDK) : simuler les deux
  moneyFusionService.fetchPaymentStatus = async (token) => {
    if (providers.moneyFusionStatut === 'THROW') throw new Error('network down');
    return {
      statut: true,
      message: 'ok',
      data: { statut: providers.moneyFusionStatut, tokenPay: token, Montant: 5000, numeroTransaction: 'TX1', moyen: 'orange' }
    };
  };
  require('fusionpay').FusionPay.prototype.checkPaymentStatus = async function(token) {
    if (providers.moneyFusionStatut === 'THROW') throw new Error('network down');
    return {
      statut: true,
      message: 'ok',
      data: { statut: providers.moneyFusionStatut, tokenPay: token, Montant: 5000, numeroTransaction: 'TX1', moyen: 'orange' }
    };
  };
  require('fusionpay').FusionPay.prototype.makePayment = async function() {
    throw new Error('makePayment ne doit pas être appelé dans les tests');
  };

  geniusPayService.webhookSecret = 'whsec_test';
  paydunyaService.checkPaymentStatus = async () => ({ success: true, status: providers.paydunyaStatus });
  paymentService.verifyPayPalWebhook = async () => null;
  paymentService.getPayPalOrder = async (orderId) => ({
    id: orderId,
    status: providers.paypalOrderStatus,
    payer: { payer_id: 'PAYER1' },
    purchase_units: [{ payments: { captures: [{ id: 'CAP1' }] } }]
  });
});

afterAll(async () => {
  await helpers.stop();
});

beforeEach(() => {
  providers.moneyFusionConfirmed = true;
  providers.moneyFusionStatut = 'paid';
  providers.paydunyaStatus = 'completed';
  providers.paypalOrderStatus = 'COMPLETED';
});

let userCounter = 0;
const newUser = (extra = {}) => helpers.createUser(User, `user${++userCounter}@example.com`, extra);
const login = async (email, password = 'Abcdefg1') => {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  return res.body.data;
};
const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
const moneyFusionWebhook = (payment, event = 'payin.session.completed') => request(app)
  .post('/api/webhooks/moneyfusion')
  .send({ event, tokenPay: payment.moneyfusion.token, Montant: 5000, frais: 100, numeroTransaction: 'TX1' });

// ---------------------------------------------------------------------------
describe('Authentification', () => {
  test('inscription avec un email à extension longue et alias +tag', async () => {
    const res = await request(app).post('/api/auth/register').send({
      firstName: 'Awa', lastName: 'Traore', email: 'awa+don@eglise.church',
      phone: '0700000001', password: 'Abcdefg1', country: 'CI', city: 'Abidjan'
    });
    expect(res.status).toBe(201);
    expect(res.body.data.token).toBeTruthy();
  });

  test('connexion Gmail quelle que soit la forme enregistrée (avec ou sans points)', async () => {
    await helpers.createUser(User, 'john.doe@gmail.com');
    await helpers.createUser(User, 'janedoe@gmail.com');

    const dotted = await request(app).post('/api/auth/login').send({ email: 'John.Doe@gmail.com', password: 'Abcdefg1' });
    const undotted = await request(app).post('/api/auth/login').send({ email: 'jane.doe@gmail.com', password: 'Abcdefg1' });

    expect(dotted.status).toBe(200);
    expect(undotted.status).toBe(200);
  });

  test('/auth/me n\'est pas soumis au limiteur de connexion et ne renvoie rien de sensible', async () => {
    const user = await newUser();
    const { token } = await login(user.email);

    let last;
    for (let i = 0; i < 30; i++) {
      last = await as(token, request(app).get('/api/auth/me'));
      expect(last.status).toBe(200);
    }
    const body = JSON.stringify(last.body);
    expect(body).not.toContain('$2');        // hash bcrypt
    expect(body).not.toContain('sessions');
  });

  test('le code de réinitialisation est invalidé après 5 essais erronés', async () => {
    const user = await newUser();
    await request(app).post('/api/auth/request-password-reset-code').send({ email: user.email });
    const stored = await User.findById(user._id).select('+passwordResetCode');
    const good = stored.passwordResetCode;
    expect(good).toMatch(/^\d{6}$/);

    const wrong = good === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/auth/reset-password-with-code').send({ email: user.email, code: wrong, newPassword: 'Nouveau123' });
    }
    const res = await request(app).post('/api/auth/reset-password-with-code').send({ email: user.email, code: good, newPassword: 'Nouveau123' });
    expect(res.status).toBe(400);

    const unknown = await request(app).post('/api/auth/reset-password-with-code').send({ email: 'personne@example.com', code: '123456', newPassword: 'Nouveau123' });
    expect(unknown.status).toBe(400);
  });

  test('le lien de réinitialisation est stocké haché et fonctionne', async () => {
    const user = await newUser();
    const emailService = require('../services/emailService');
    let sentToken;
    const original = emailService.sendPasswordResetEmail;
    emailService.sendPasswordResetEmail = async (email, firstName, token) => { sentToken = token; };

    await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    emailService.sendPasswordResetEmail = original;

    const stored = await User.findById(user._id).select('+passwordResetToken');
    expect(sentToken).toBeTruthy();
    expect(stored.passwordResetToken).not.toBe(sentToken);

    const res = await request(app).post(`/api/auth/reset-password/${sentToken}`).send({ password: 'Nouveau123' });
    expect(res.status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: 'Nouveau123' })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe('Sessions', () => {
  test('la déconnexion invalide l\'access token et le refresh token', async () => {
    const user = await newUser();
    const { token, refreshToken } = await login(user.email);

    expect((await as(token, request(app).get('/api/auth/me'))).status).toBe(200);
    expect((await as(token, request(app).post('/api/auth/logout'))).status).toBe(200);

    expect((await as(token, request(app).get('/api/auth/me'))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken })).status).toBe(401);
  });

  test('rotation du refresh token : un ancien token rejoué ferme la session', async () => {
    const user = await newUser();
    const first = await login(user.email);

    const rotated = await request(app).post('/api/auth/refresh').send({ refreshToken: first.refreshToken });
    expect(rotated.status).toBe(200);
    expect(rotated.body.data.refreshToken).not.toBe(first.refreshToken);

    // Requête concurrente de la même application : tolérée pendant le délai de grâce
    const concurrent = await request(app).post('/api/auth/refresh').send({ refreshToken: first.refreshToken });
    expect(concurrent.status).toBe(200);

    // Passé ce délai, rejouer l'ancien token est traité comme un vol
    await User.updateOne({ _id: user._id }, { $set: { 'sessions.$[].rotatedAt': new Date(Date.now() - 5 * 60 * 1000) } });
    const replay = await request(app).post('/api/auth/refresh').send({ refreshToken: first.refreshToken });
    expect(replay.status).toBe(401);
    expect((await as(rotated.body.data.token, request(app).get('/api/auth/me'))).status).toBe(401);
  });

  test('changer de mot de passe déconnecte les autres appareils', async () => {
    const user = await newUser();
    const phone = await login(user.email);
    const laptop = await login(user.email);

    const res = await as(laptop.token, request(app).put('/api/auth/change-password'))
      .send({ currentPassword: 'Abcdefg1', newPassword: 'Nouveau123' });
    expect(res.status).toBe(200);

    expect((await as(phone.token, request(app).get('/api/auth/me'))).status).toBe(401);
    expect((await as(res.body.data.token, request(app).get('/api/auth/me'))).status).toBe(200);
  });

  test('les tokens émis avant la mise en place des sessions restent acceptés', async () => {
    const user = await newUser();
    const legacyToken = user.generateAuthToken();
    const legacyRefresh = user.generateRefreshToken();

    expect((await as(legacyToken, request(app).get('/api/auth/me'))).status).toBe(200);
    const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken: legacyRefresh });
    expect(refreshed.status).toBe(200);
    expect((await as(refreshed.body.data.token, request(app).get('/api/auth/me'))).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe('Création de dons', () => {
  let token;
  beforeAll(async () => {
    token = (await newUser()).generateAuthToken();
  });

  test('montant inférieur au minimum : 400', async () => {
    const res = await as(token, request(app).post('/api/donations'))
      .send({ amount: 150, currency: 'XOF', category: 'don_ponctuel', type: 'one_time', paymentMethod: 'moneyfusion' });
    expect(res.status).toBe(400);
  });

  test('le minimum dépend de la devise : 50 USD est accepté', async () => {
    const res = await as(token, request(app).post('/api/donations'))
      .send({ amount: 50, currency: 'USD', category: 'don_ponctuel', type: 'one_time', paymentMethod: 'card' });
    expect(res.status).toBe(201);
  });

  test('don récurrent mensuel sans jour précisé : accepté', async () => {
    const res = await as(token, request(app).post('/api/donations')).send({
      amount: 5000, currency: 'XOF', category: 'don_mensuel', type: 'recurring', paymentMethod: 'moneyfusion',
      recurring: { frequency: 'monthly', startDate: new Date().toISOString() }
    });
    expect(res.status).toBe(201);
    expect(res.body.data.donation.recurring.nextPaymentDate).toBeTruthy();
  });

  test('une échéance du 31 est ramenée à la fin du mois', () => {
    const donation = new Donation({
      user: new (require('mongoose').Types.ObjectId)(), amount: 500, category: 'don_mensuel',
      type: 'recurring', paymentMethod: 'card',
      recurring: { frequency: 'monthly', dayOfMonth: 31, startDate: new Date('2030-01-31T10:00:00Z'), nextPaymentDate: new Date('2030-02-10T10:00:00Z') }
    });
    expect(donation.calculateNextPaymentDate().getUTCMonth()).toBe(1); // février
  });
});

// ---------------------------------------------------------------------------
describe('Finalisation des paiements (MoneyFusion)', () => {
  let donor, token, donation, payment;

  beforeAll(async () => {
    donor = await newUser();
    token = donor.generateAuthToken();
    donation = await helpers.createDonation(Donation, donor);
    payment = await helpers.createMoneyFusionPayment(Payment, donor, donation);
  });

  const donorEmails = () => helpers.emails.filter(e => e.to === donor.email).length;

  test('un webhook "completed" non confirmé par MoneyFusion est ignoré', async () => {
    providers.moneyFusionConfirmed = false;
    const res = await moneyFusionWebhook(payment);
    expect(res.status).toBe(200);
    expect((await Payment.findById(payment._id)).status).toBe('processing');
  });

  test('un webhook confirmé complète le paiement, le don et les statistiques', async () => {
    await moneyFusionWebhook(payment);

    const p = await Payment.findById(payment._id);
    const d = await Donation.findById(donation._id);
    const u = await User.findById(donor._id);

    expect(p.status).toBe('completed');
    expect(p.moneyfusion.status).toBe('paid');
    expect(p.moneyfusion.token).toBe(payment.moneyfusion.token);
    expect(d.status).toBe('completed');
    expect(String(d.payment)).toBe(String(p._id));
    expect([u.totalDonations, u.donationCount]).toEqual([5000, 1]);
    expect(donorEmails()).toBe(1);
  });

  test('rejouer le webhook et vérifier plusieurs fois ne recompte pas le don', async () => {
    await moneyFusionWebhook(payment);
    const verify = await as(token, request(app).post(`/api/payments/${payment._id}/verify`));
    await as(token, request(app).post(`/api/payments/${payment._id}/verify`));

    const u = await User.findById(donor._id);
    expect([u.totalDonations, u.donationCount]).toEqual([5000, 1]);
    expect(donorEmails()).toBe(1);
    // Le client reçoit toujours la structure brute de MoneyFusion
    expect(verify.body.statut).toBe(true);
    expect(verify.body.data.statut).toBe('paid');
  });

  test('l\'échec tardif d\'un ancien paiement ne rétrograde pas un don payé', async () => {
    const abandoned = await helpers.createMoneyFusionPayment(Payment, donor, donation);
    providers.moneyFusionStatut = 'no paid';
    await as(token, request(app).post(`/api/payments/${abandoned._id}/verify`));
    await moneyFusionWebhook(payment, 'payin.session.cancelled');

    expect((await Payment.findById(abandoned._id)).status).toBe('failed');
    expect((await Payment.findById(payment._id)).status).toBe('completed');
    expect((await Donation.findById(donation._id)).status).toBe('completed');
  });

  test('fournisseur injoignable : le paiement reste en attente', async () => {
    const d = await helpers.createDonation(Donation, donor);
    const p = await helpers.createMoneyFusionPayment(Payment, donor, d);
    providers.moneyFusionStatut = 'THROW';
    await as(token, request(app).post(`/api/payments/${p._id}/verify`));
    expect((await Payment.findById(p._id)).status).toBe('processing');
  });

  test('confirmations simultanées : une seule est comptée', async () => {
    const user = await newUser();
    const d = await helpers.createDonation(Donation, user);
    const p = await helpers.createMoneyFusionPayment(Payment, user, d);

    const results = await Promise.all([1, 2, 3, 4, 5].map(async () =>
      completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' })
    ));

    const u = await User.findById(user._id);
    expect(results.filter(r => !r.alreadyCompleted)).toHaveLength(1);
    expect([u.totalDonations, u.donationCount]).toEqual([5000, 1]);
  });

  test('les statistiques résistent à un document utilisateur chargé partiellement', async () => {
    const user = await newUser();
    await user.updateDonationStats(400000);
    const partial = await User.findById(user._id).select('firstName lastName email');
    await partial.updateDonationStats(1000);

    const u = await User.findById(user._id);
    expect([u.totalDonations, u.donationCount]).toEqual([401000, 2]);
    expect(u.partnerLevel).toBe('bronze');
  });

  test('le reçu email respecte la préférence « Notifications de dons par email »', async () => {
    const emailService = require('../services/emailService');
    const original = emailService.sendDonationReceiptEmail;
    const sentTo = [];
    emailService.sendDonationReceiptEmail = async (email) => { sentTo.push(email); };
    try {
      const optedOut = await newUser({ emailNotifications: { donations: false, reminders: true, newsletters: false } });
      const optedIn = await newUser();
      for (const u of [optedOut, optedIn]) {
        const d = await helpers.createDonation(Donation, u);
        const p = await helpers.createMoneyFusionPayment(Payment, u, d);
        await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });
      }
      expect(sentTo).toEqual([optedIn.email]);
    } finally {
      emailService.sendDonationReceiptEmail = original;
    }
  });

  test('SMS de confirmation seulement si « SMS pour les dons » est activé', async () => {
    const smsService = require('../services/smsService');
    const original = { isAvailable: smsService.isAvailable, sendSms: smsService.sendSms };
    const sent = [];
    smsService.isAvailable = () => true;
    smsService.sendSms = async (to, message) => { sent.push({ to, message }); return { success: true }; };
    try {
      const optedIn = await newUser({ smsNotifications: { donations: true, reminders: false } });
      const optedOut = await newUser();
      for (const u of [optedIn, optedOut]) {
        const d = await helpers.createDonation(Donation, u, { amount: 1000 });
        const p = await helpers.createMoneyFusionPayment(Payment, u, d);
        await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });
        // Une 2e confirmation (webhook + vérification) ne renvoie pas de SMS
        await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });
      }
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe(optedIn.phone);
      expect(sent[0].message).toContain('1 000 FCFA');
    } finally {
      Object.assign(smsService, original);
    }
  });

  test('un don en euros est compté en XOF', async () => {
    const user = await newUser();
    const d = await helpers.createDonation(Donation, user, { amount: 200, currency: 'EUR' });
    const p = await helpers.createMoneyFusionPayment(Payment, user, d);
    await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });

    expect((await User.findById(user._id)).totalDonations).toBe(Math.round(200 * 655.957));
  });

  test('cron : expire les paiements abandonnés et complète une seule fois les paiements payés', async () => {
    const user = await newUser();
    const oldDonation = await helpers.createDonation(Donation, user);
    const oldPayment = await helpers.createMoneyFusionPayment(Payment, user, oldDonation);
    await Payment.collection.updateOne({ _id: oldPayment._id }, { $set: { createdAt: new Date(Date.now() - 30 * 3600 * 1000) } });

    providers.moneyFusionStatut = 'pending';
    await moneyFusionService.checkPendingPayments(2);
    expect((await Payment.findById(oldPayment._id)).status).toBe('expired');
    expect((await Donation.findById(oldDonation._id)).status).toBe('failed');

    const paidDonation = await helpers.createDonation(Donation, user);
    const paidPayment = await helpers.createMoneyFusionPayment(Payment, user, paidDonation);
    await Payment.collection.updateOne({ _id: paidPayment._id }, { $set: { createdAt: new Date(Date.now() - 3 * 3600 * 1000) } });

    // MoneyFusion répond « payé » pour tous les jetons : le paiement en attente est complété
    // et l'ancien paiement expiré, payé en retard, est rattrapé. Deux passages du cron ne
    // doivent compter chaque don qu'une seule fois.
    providers.moneyFusionStatut = 'paid';
    await moneyFusionService.checkPendingPayments(2);
    await moneyFusionService.checkPendingPayments(2);
    expect((await Payment.findById(paidPayment._id)).status).toBe('completed');
    expect((await Payment.findById(oldPayment._id)).status).toBe('completed');
    expect((await User.findById(user._id)).donationCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
describe('Webhooks des autres fournisseurs', () => {
  let donor;
  beforeAll(async () => { donor = await newUser(); });

  test('GeniusPay : signature vérifiée sur le body brut', async () => {
    const donation = await helpers.createDonation(Donation, donor, { paymentMethod: 'geniuspay' });
    const payment = await Payment.create({
      user: donor._id, donation: donation._id, amount: 5000, currency: 'XOF', paymentMethod: 'geniuspay',
      provider: 'geniuspay', status: 'processing', geniuspay: { reference: 'GP-REF-1', status: 'pending' }
    });
    const body = JSON.stringify({ id: 'evt_1', event: 'payment.success', data: { reference: 'GP-REF-1', amount: 5000, currency: 'XOF', fees: 150, net_amount: 4850, status: 'completed' } });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = crypto.createHmac('sha256', 'whsec_test').update(`${timestamp}.${body}`).digest('hex');
    const post = (sig) => request(app).post('/api/webhooks/geniuspay')
      .set('Content-Type', 'application/json').set('X-Webhook-Signature', sig).set('X-Webhook-Timestamp', timestamp).send(body);

    expect((await post('ab'.repeat(32))).status).toBe(401);
    expect((await Payment.findById(payment._id)).status).toBe('processing');

    expect((await post(signature)).status).toBe(200);
    expect((await Payment.findById(payment._id)).status).toBe('completed');
  });

  test('PayDunya : confirmation auprès de l\'API, formats JSON et formulaire', async () => {
    const donation = await helpers.createDonation(Donation, donor, { paymentMethod: 'paydunya' });
    const payment = await Payment.create({
      user: donor._id, donation: donation._id, amount: 5000, currency: 'XOF', paymentMethod: 'orange-money-ci',
      provider: 'paydunya', status: 'processing', paydunya: { token: 'pd_tok_1', transactionId: 'PDTX1' }
    });

    const intermediate = await request(app).post('/api/webhooks/paydunya').send({ token: 'pd_tok_1', response_code: '42', response_text: 'en cours' });
    expect(intermediate.status).toBe(200);

    providers.paydunyaStatus = 'pending';
    await request(app).post('/api/webhooks/paydunya').send({ token: 'pd_tok_1', response_code: '00' });
    expect((await Payment.findById(payment._id)).status).toBe('processing');

    providers.paydunyaStatus = 'completed';
    const form = await request(app).post('/api/webhooks/paydunya').type('form').send('data[token]=pd_tok_1&data[response_code]=00');
    expect(form.status).toBe(200);
    expect((await Payment.findById(payment._id)).status).toBe('completed');
    expect((await Donation.findById(donation._id)).status).toBe('completed');
  });

  test('Stripe : payment_intent.succeeded complète le paiement, signature obligatoire', async () => {
    const donation = await helpers.createDonation(Donation, donor, { paymentMethod: 'card' });
    const payment = await Payment.create({
      user: donor._id, donation: donation._id, amount: 5000, currency: 'XOF', paymentMethod: 'card',
      provider: 'stripe', status: 'processing', stripe: { paymentIntentId: 'pi_test_1' }
    });
    const body = JSON.stringify({
      id: 'evt_stripe_1', object: 'event', type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_test_1', object: 'payment_intent', status: 'succeeded', latest_charge: 'ch_1', payment_method: 'pm_1' } }
    });
    const stripe = require('stripe')('sk_test_dummy');
    const header = stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_stripe_test' });
    const post = (sig) => request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('Stripe-Signature', sig).send(body);

    expect((await post('t=1,v1=deadbeef')).status).toBe(400);
    expect((await Payment.findById(payment._id)).status).toBe('processing');

    expect((await post(header)).status).toBe(200);
    const p = await Payment.findById(payment._id);
    expect(p.status).toBe('completed');
    expect(p.stripe.chargeId).toBe('ch_1');
    expect((await Donation.findById(donation._id)).status).toBe('completed');
  });

  test('PayPal : la commande est relue chez PayPal avant validation', async () => {
    const donation = await helpers.createDonation(Donation, donor, { paymentMethod: 'paypal' });
    const payment = await Payment.create({
      user: donor._id, donation: donation._id, amount: 5000, currency: 'XOF', paymentMethod: 'paypal',
      provider: 'paypal', status: 'processing', paypal: { orderId: 'ORDER1' }
    });
    const event = {
      id: 'WH-1', event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: { id: 'CAP1', status: 'COMPLETED', supplementary_data: { related_ids: { order_id: 'ORDER1' } } }
    };

    providers.paypalOrderStatus = 'CREATED';
    await request(app).post('/api/webhooks/paypal').send(event);
    expect((await Payment.findById(payment._id)).status).toBe('processing');

    providers.paypalOrderStatus = 'COMPLETED';
    const res = await request(app).post('/api/webhooks/paypal').send(event);
    expect(res.status).toBe(200);
    const p = await Payment.findById(payment._id);
    expect(p.status).toBe('completed');
    expect(p.paypal.captureId).toBe('CAP1');
  });
});

// ---------------------------------------------------------------------------
describe('Dons récurrents', () => {
  test('une échéance due crée un don à régler, prévient le donateur et n\'est créée qu\'une fois', async () => {
    const user = await newUser({ smsNotifications: { donations: false, reminders: true } });
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const parent = await helpers.createDonation(Donation, user, {
      type: 'recurring', category: 'don_mensuel', status: 'completed',
      recurring: { frequency: 'monthly', dayOfMonth: yesterday.getDate(), startDate: yesterday, nextPaymentDate: yesterday, isActive: true }
    });
    const emailsBefore = helpers.emails.filter(e => e.to === user.email).length;

    const first = await recurring.processDueRecurringDonations();
    const second = await recurring.processDueRecurringDonations();

    const occurrences = await Donation.find({ recurringParent: parent._id });
    const refreshed = await Donation.findById(parent._id);

    expect(first.created).toBe(1);
    expect(second.created).toBe(0);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0].status).toBe('pending');
    expect(occurrences[0].type).toBe('one_time');
    expect(occurrences[0].occurrenceNumber).toBe(1);
    expect(refreshed.recurring.nextPaymentDate.getTime()).toBeGreaterThan(Date.now());
    expect(refreshed.recurring.totalExecutions).toBe(1);
    expect(helpers.emails.filter(e => e.to === user.email).length).toBe(emailsBefore + 1);

    // Payer l'échéance la compte dans les statistiques
    const payment = await helpers.createMoneyFusionPayment(Payment, user, occurrences[0]);
    await completion.completePayment(await Payment.findById(payment._id).populate('user donation'), { source: 'test' });
    expect((await User.findById(user._id)).donationCount).toBe(1);
  });

  test('l\'abonnement s\'arrête au nombre maximal d\'échéances', async () => {
    const user = await newUser();
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const parent = await helpers.createDonation(Donation, user, {
      type: 'recurring', category: 'don_mensuel', status: 'completed',
      recurring: { frequency: 'daily', startDate: yesterday, nextPaymentDate: yesterday, isActive: true, maxOccurrences: 1 }
    });

    await recurring.processDueRecurringDonations();

    expect((await Donation.findById(parent._id)).recurring.isActive).toBe(false);
    expect(await Donation.countDocuments({ recurringParent: parent._id })).toBe(1);
  });

  test('un abonnement jamais payé ne génère pas d\'échéance', async () => {
    const user = await newUser();
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const parent = await helpers.createDonation(Donation, user, {
      type: 'recurring', category: 'don_mensuel', status: 'pending',
      recurring: { frequency: 'daily', startDate: yesterday, nextPaymentDate: yesterday, isActive: true }
    });

    await recurring.processDueRecurringDonations();
    expect(await Donation.countDocuments({ recurringParent: parent._id })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('Accès et garde-fous', () => {
  let owner, ownerToken, other, otherToken, donation, payment;

  beforeAll(async () => {
    owner = await newUser();
    other = await newUser();
    ownerToken = owner.generateAuthToken();
    otherToken = other.generateAuthToken();
    donation = await helpers.createDonation(Donation, owner);
    payment = await helpers.createMoneyFusionPayment(Payment, owner, donation);
    await completion.completePayment(await Payment.findById(payment._id).populate('user donation'), { source: 'test' });
  });

  test('aperçu du reçu : propriétaire uniquement, mêmes informations que le PDF', async () => {
    const preview = await as(ownerToken, request(app).get(`/api/documents/donation-receipt/${donation._id}/preview`));
    expect(preview.status).toBe(200);
    const r = preview.body.data.receipt;
    expect(r.donationId).toBe(String(donation._id));
    expect(r.status).toBe('completed');
    expect(r.categoryLabel).toBe('Don ponctuel');
    expect(r.donor.name).toBe(`${owner.firstName} ${owner.lastName}`);
    expect(r.amount).toBe(5000);

    const forbidden = await as(otherToken, request(app).get(`/api/documents/donation-receipt/${donation._id}/preview`));
    expect(forbidden.status).toBe(403);
    const invalid = await as(ownerToken, request(app).get('/api/documents/donation-receipt/pas-un-id/preview'));
    expect(invalid.status).toBe(400);

    // Le PDF reste disponible
    const pdf = await as(ownerToken, request(app).get(`/api/documents/donation-receipt/${donation._id}`));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
  });

  test('les statistiques personnelles ne sont plus à zéro', async () => {
    const payments = await as(ownerToken, request(app).get('/api/payments/stats?period=year'));
    const donations = await as(ownerToken, request(app).get(`/api/users/${owner._id}/donations`));

    expect(payments.body.data.stats.totalTransactions).toBeGreaterThan(0);
    expect(donations.body.data.stats.totalCount).toBeGreaterThan(0);
  });

  test('le paiement d\'un autre utilisateur n\'est pas lisible', async () => {
    expect((await as(otherToken, request(app).get(`/api/payments/donation/${donation._id}`))).status).toBe(403);
    expect((await as(ownerToken, request(app).get(`/api/payments/donation/${donation._id}`))).status).toBe(200);
  });

  test('un don déjà payé ne peut pas être repayé ni son paiement réinitialisé', async () => {
    const again = await as(ownerToken, request(app).post('/api/payments/initialize'))
      .send({ donationId: String(donation._id), provider: 'moneyfusion', paymentMethod: 'moneyfusion' });
    expect(again.status).toBe(409);

    const pending = await helpers.createDonation(Donation, owner);
    const reuse = await as(ownerToken, request(app).post('/api/payments/initialize'))
      .send({ donationId: String(pending._id), provider: 'moneyfusion', paymentMethod: 'moneyfusion', existingPaymentId: String(payment._id) });
    expect([400, 409]).toContain(reuse.status);
    expect((await Payment.findById(payment._id)).status).toBe('completed');
  });

  test('le classement masque les noms et ignore les dons anonymes', async () => {
    const anonymous = await newUser({ lastName: 'Secret' });
    const d = await helpers.createDonation(Donation, anonymous, { amount: 900000, isAnonymous: true, status: 'completed' });
    expect(d.isAnonymous).toBe(true);

    const res = await as(ownerToken, request(app).get('/api/users/leaderboard?period=all&limit=50'));
    expect(res.status).toBe(200);

    const entries = res.body.data.leaderboard;
    expect(entries.some(e => String(e._id) === String(anonymous._id))).toBe(false);
    const mine = entries.find(e => String(e._id) === String(owner._id));
    expect(mine.lastName).toBe('K.');
    expect(JSON.stringify(entries)).not.toContain('Kouassi');
  });

  test('un utilisateur ne peut pas s\'abonner au canal WebSocket du paiement d\'un autre', async () => {
    const socket = (user) => ({ userId: String(user._id), user });
    const channel = `payment:${payment._id}`;

    expect(await websocketService.checkChannelPermissions(socket(owner), channel, {})).toBe(true);
    expect(await websocketService.checkChannelPermissions(socket(other), channel, {})).toBe(false);
    expect(await websocketService.checkChannelPermissions(socket(owner), `payment:${payment.moneyfusion.token}`, {})).toBe(true);
  });

  test('la mise à jour du profil ignore les champs réservés', async () => {
    const res = await as(ownerToken, request(app).put('/api/users/profile'))
      .send({ occupation: 'Enseignant', notes: [{ content: 'injecté' }], isComplete: true });
    expect(res.status).toBe(200);

    const Profile = require('../models/Profile');
    const profile = await Profile.findOne({ user: owner._id });
    expect(profile.occupation).toBe('Enseignant');
    expect(profile.notes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('Remboursements', () => {
  let treasurerToken;

  const paidDonation = async (extra = {}) => {
    const user = await newUser();
    const donation = await helpers.createDonation(Donation, user, extra);
    const payment = await helpers.createMoneyFusionPayment(Payment, user, donation);
    await completion.completePayment(await Payment.findById(payment._id).populate('user donation'), { source: 'test' });
    return { user, donation, payment };
  };
  const refund = (payment, body) => as(treasurerToken, request(app).post(`/api/payments/${payment._id}/refund`)).send(body);

  beforeAll(async () => {
    treasurerToken = (await newUser({ role: 'treasurer' })).generateAuthToken();
  });

  test('remboursement total : le don passe à « remboursé » et sort des statistiques', async () => {
    const { user, donation, payment } = await paidDonation();
    expect((await User.findById(user._id)).totalDonations).toBe(5000);

    const res = await refund(payment, { reason: 'Erreur de montant', manual: true, reference: 'OM-123' });
    expect(res.status).toBe(200);
    expect(res.body.data.paymentStatus).toBe('refunded');

    const u = await User.findById(user._id);
    expect((await Payment.findById(payment._id)).status).toBe('refunded');
    expect((await Donation.findById(donation._id)).status).toBe('refunded');
    expect([u.totalDonations, u.donationCount]).toEqual([0, 0]);
  });

  test('remboursement partiel : le montant net reste compté, puis le solde est remboursable', async () => {
    const { user, donation, payment } = await paidDonation();

    const partial = await refund(payment, { amount: 2000, reason: 'Geste commercial', manual: true });
    expect(partial.status).toBe(200);
    expect(partial.body.data.paymentStatus).toBe('partially_refunded');

    let u = await User.findById(user._id);
    let d = await Donation.findById(donation._id);
    expect([u.totalDonations, u.donationCount]).toEqual([3000, 1]);
    expect([d.status, d.refundedAmount]).toEqual(['completed', 2000]);

    // Les statistiques calculées par agrégation comptent aussi le montant net
    const stats = await as(user.generateAuthToken(), request(app).get('/api/donations/stats'));
    expect(stats.body.data.stats.totalAmount).toBe(3000);

    const tooMuch = await refund(payment, { amount: 4000, reason: 'Trop élevé', manual: true });
    expect(tooMuch.status).toBe(400);

    const rest = await refund(payment, { reason: 'Solde restant', manual: true });
    expect(rest.status).toBe(200);
    u = await User.findById(user._id);
    d = await Donation.findById(donation._id);
    expect([u.totalDonations, u.donationCount]).toEqual([0, 0]);
    expect(d.status).toBe('refunded');
    expect((await Payment.findById(payment._id)).status).toBe('refunded');
  });

  test('fournisseur sans remboursement automatique : rien n\'est modifié', async () => {
    const { user, payment } = await paidDonation();

    const res = await refund(payment, { reason: 'Demande du donateur' });
    expect(res.status).toBe(400);

    const p = await Payment.findById(payment._id);
    expect(p.status).toBe('completed');
    expect(p.refund.amount).toBe(0);
    expect((await User.findById(user._id)).totalDonations).toBe(5000);
  });

  test('deux remboursements simultanés ne dépassent pas le montant payé', async () => {
    const { user, payment } = await paidDonation();

    const results = await Promise.all([
      refund(payment, { amount: 3000, reason: 'Double clic', manual: true }),
      refund(payment, { amount: 3000, reason: 'Double clic', manual: true })
    ]);

    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await Payment.findById(payment._id)).refund.amount).toBe(3000);
    expect((await User.findById(user._id)).totalDonations).toBe(2000);
  });

  test('un utilisateur simple ne peut pas rembourser', async () => {
    const { user, payment } = await paidDonation();
    const res = await as(user.generateAuthToken(), request(app).post(`/api/payments/${payment._id}/refund`))
      .send({ reason: 'Je veux mon argent', manual: true });
    expect(res.status).toBe(403);
  });

  test('le montant remboursé chez Stripe / PayPal suit la conversion de l\'encaissement', () => {
    expect(paymentService.toStripeAmount(6550, 'XOF')).toBe(1000);   // 10,00 EUR en centimes
    expect(paymentService.toStripeAmount(10, 'EUR')).toBe(1000);
    expect(paymentService.toPayPalAmount(6000, 'XOF')).toEqual({ value: '10.00', currency_code: 'USD' });
    expect(paymentService.toPayPalAmount(10, 'USD')).toEqual({ value: '10.00', currency_code: 'USD' });
  });
});

// ---------------------------------------------------------------------------
describe('Modifications d\'un don par un administrateur', () => {
  let adminToken;

  beforeAll(async () => {
    adminToken = (await newUser({ role: 'admin' })).generateAuthToken();
  });

  test('valider un don à la main : compté en XOF, reçu envoyé, une seule fois', async () => {
    const user = await newUser();
    const donation = await helpers.createDonation(Donation, user, { amount: 100, currency: 'EUR', paymentMethod: 'cash' });
    const emailsBefore = helpers.emails.filter(e => e.to === user.email).length;
    const setStatus = (status) => as(adminToken, request(app).patch(`/api/donations/${donation._id}/status`)).send({ status });

    expect((await setStatus('completed')).status).toBe(200);
    await setStatus('completed');

    const u = await User.findById(user._id);
    expect([u.totalDonations, u.donationCount]).toEqual([Math.round(100 * 655.957), 1]);
    expect(helpers.emails.filter(e => e.to === user.email).length).toBe(emailsBefore + 1);

    // Revenir en arrière retire le don des statistiques
    expect((await setStatus('cancelled')).status).toBe(200);
    const after = await User.findById(user._id);
    expect([after.totalDonations, after.donationCount]).toEqual([0, 0]);
  });

  test('corriger le montant d\'un don complété ajuste le total du donateur', async () => {
    const user = await newUser();
    const donation = await helpers.createDonation(Donation, user);
    const payment = await helpers.createMoneyFusionPayment(Payment, user, donation);
    await completion.completePayment(await Payment.findById(payment._id).populate('user donation'), { source: 'test' });

    const res = await as(adminToken, request(app).put(`/api/donations/${donation._id}`)).send({ amount: 8000 });
    expect(res.status).toBe(200);

    const u = await User.findById(user._id);
    expect([u.totalDonations, u.donationCount]).toEqual([8000, 1]);

    const invalid = await as(adminToken, request(app).put(`/api/donations/${donation._id}`)).send({ amount: 50 });
    expect(invalid.status).toBe(400);
    expect((await User.findById(user._id)).totalDonations).toBe(8000);
  });

  test('franchir un seuil par correction met à jour le niveau de partenaire', async () => {
    const user = await newUser();
    const donation = await helpers.createDonation(Donation, user, { amount: 200000, status: 'pending' });

    await as(adminToken, request(app).patch(`/api/donations/${donation._id}/status`)).send({ status: 'completed' });
    expect((await User.findById(user._id)).partnerLevel).toBe('classique');

    await as(adminToken, request(app).put(`/api/donations/${donation._id}`)).send({ amount: 400000 });
    expect((await User.findById(user._id)).partnerLevel).toBe('bronze');

    await as(adminToken, request(app).put(`/api/donations/${donation._id}`)).send({ status: 'cancelled' });
    expect((await User.findById(user._id)).partnerLevel).toBe('classique');
  });
});

// ---------------------------------------------------------------------------
describe('Tickets de support', () => {
  let owner, ownerToken, outsiderToken, agent, agentToken, ticketId;
  const Ticket = () => require('../models/Ticket');

  beforeAll(async () => {
    owner = await newUser();
    ownerToken = owner.generateAuthToken();
    outsiderToken = (await newUser()).generateAuthToken();
    agent = await newUser({ role: 'support_agent' });
    agentToken = agent.generateAuthToken();

    const res = await as(ownerToken, request(app).post('/api/tickets'))
      .send({ subject: 'Paiement <b>bloqué</b>', description: 'Mon paiement ne passe pas depuis hier soir.', category: 'payment' });
    expect(res.status).toBe(201);
    ticketId = res.body.data.ticket.id;
  });

  test('le support est prévenu à la création du ticket', () => {
    expect(helpers.emails.some(e => e.to === agent.email && e.subject.includes('créé'))).toBe(true);
  });

  test('un agent de support voit les tickets des utilisateurs', async () => {
    const list = await as(agentToken, request(app).get('/api/tickets?limit=50'));
    expect(list.body.data.tickets.some(t => String(t._id) === String(ticketId))).toBe(true);
    expect((await as(agentToken, request(app).get(`/api/tickets/${ticketId}`))).status).toBe(200);
  });

  test('un autre utilisateur ne peut ni lire ni changer le statut du ticket', async () => {
    expect((await as(outsiderToken, request(app).get(`/api/tickets/${ticketId}`))).status).toBe(403);
    const res = await as(outsiderToken, request(app).post(`/api/tickets/${ticketId}/status`)).send({ status: 'cancelled', reason: 'Annulation forcée' });
    expect(res.status).toBe(403);
    expect((await Ticket().findById(ticketId)).status).toBe('open');
  });

  test('le créateur ne peut pas réécrire les champs protégés du ticket', async () => {
    const res = await as(ownerToken, request(app).put(`/api/tickets/${ticketId}`))
      .send({ description: 'Description mise à jour par son auteur.', status: 'resolved', priority: 'urgent', user: String(agent._id) });
    expect(res.status).toBe(200);

    const ticket = await Ticket().findById(ticketId);
    expect(ticket.description).toBe('Description mise à jour par son auteur.');
    expect(ticket.status).toBe('open');
    expect(ticket.priority).toBe('medium');
    expect(String(ticket.user)).toBe(String(owner._id));

    const resolve = await as(ownerToken, request(app).post(`/api/tickets/${ticketId}/status`)).send({ status: 'resolved', reason: 'Je me déclare résolu' });
    expect(resolve.status).toBe(403);
  });

  test('un ticket ne peut être assigné qu\'au support, et l\'email d\'assignation a un objet', async () => {
    const toUser = await as(agentToken, request(app).post(`/api/tickets/${ticketId}/assign`)).send({ assignedTo: String(owner._id) });
    expect(toUser.status).toBe(400);

    const toAgent = await as(agentToken, request(app).post(`/api/tickets/${ticketId}/assign`)).send({ assignedTo: String(agent._id) });
    expect(toAgent.status).toBe(200);
    const mail = helpers.emails.filter(e => e.to === agent.email).pop();
    expect(mail.subject).toContain('Ticket assigné');
  });

  test('les commentaires internes ne sont pas visibles du créateur', async () => {
    await as(agentToken, request(app).post(`/api/tickets/${ticketId}/comments`)).send({ content: 'Note interne confidentielle', isInternal: true });
    await as(agentToken, request(app).post(`/api/tickets/${ticketId}/comments`)).send({ content: 'Bonjour, nous regardons votre dossier.' });

    const detail = await as(ownerToken, request(app).get(`/api/tickets/${ticketId}`));
    const list = await as(ownerToken, request(app).get('/api/tickets'));
    expect(JSON.stringify(detail.body)).not.toContain('confidentielle');
    expect(JSON.stringify(list.body)).not.toContain('confidentielle');
    expect(JSON.stringify(detail.body)).toContain('nous regardons votre dossier');

    const staffView = await as(agentToken, request(app).get(`/api/tickets/${ticketId}`));
    expect(JSON.stringify(staffView.body)).toContain('confidentielle');
    // La réponse publique est notifiée au créateur avec un objet
    expect(helpers.emails.filter(e => e.to === owner.email).pop().subject).toContain('Nouvelle réponse');
  });

  test('une pièce jointe sans fichier est refusée (plus de fichier factice)', async () => {
    const res = await as(ownerToken, request(app).post(`/api/tickets/${ticketId}/attachments`));
    expect(res.status).toBe(400);
    expect((await Ticket().findById(ticketId)).attachments).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('Notifications', () => {
  test('un utilisateur ne voit ni les autres destinataires ni les autres lecteurs', async () => {
    const adminToken = (await newUser({ role: 'admin' })).generateAuthToken();
    const alice = await newUser();
    const bob = await newUser();
    const carol = await newUser();

    const created = await as(adminToken, request(app).post('/api/notifications'))
      .send({ titre: 'Réunion', message: 'Réunion des partenaires samedi.', destinataires: [String(alice._id), String(bob._id)] });
    expect(created.status).toBe(201);
    const id = created.body.data.notification.id;

    await as(bob.generateAuthToken(), request(app).patch(`/api/notifications/${id}/read`));
    const notRecipient = await as(carol.generateAuthToken(), request(app).patch(`/api/notifications/${id}/read`));
    expect(notRecipient.status).toBe(404);

    const mine = await as(alice.generateAuthToken(), request(app).get('/api/notifications/my'));
    const notif = mine.body.data.notifications.find(n => String(n.id) === String(id));
    expect(notif.destinataires).toEqual([String(alice._id)]);
    expect(notif.lue).toEqual([]);

    const invalid = await as(adminToken, request(app).post('/api/notifications'))
      .send({ titre: 'Test', message: 'Destinataires invalides', destinataires: ['pas-un-id'] });
    expect(invalid.status).toBe(400);
  });

  test('un paiement confirmé ou non abouti crée une notification in-app, lisible et marquable', async () => {
    const user = await newUser();
    const userToken = user.generateAuthToken();

    const paidDonation = await helpers.createDonation(Donation, user);
    const paid = await helpers.createMoneyFusionPayment(Payment, user, paidDonation);
    await completion.completePayment(await Payment.findById(paid._id).populate('user donation'), { source: 'test' });
    // Une seconde confirmation ne doit pas créer de doublon
    await completion.completePayment(await Payment.findById(paid._id).populate('user donation'), { source: 'test' });

    const failedDonation = await helpers.createDonation(Donation, user);
    const failed = await helpers.createMoneyFusionPayment(Payment, user, failedDonation);
    await completion.failPayment(await Payment.findById(failed._id).populate('user donation'), 'Refusé', { source: 'test' });

    let mine = await as(userToken, request(app).get('/api/notifications/my'));
    const titles = mine.body.data.notifications.map(n => n.titre);
    expect(titles.filter(t => t === 'Paiement confirmé')).toHaveLength(1);
    expect(titles).toContain('Paiement non abouti');
    expect(mine.body.data.unreadCount).toBeGreaterThanOrEqual(2);
    const confirmed = mine.body.data.notifications.find(n => n.titre === 'Paiement confirmé');
    expect(confirmed.type).toBe('payment');
    expect(confirmed.data.donationId).toBe(String(paidDonation._id));
    expect(confirmed.read).toBe(false);

    const count = await as(userToken, request(app).get('/api/notifications/my/unread-count'));
    expect(count.body.data.unreadCount).toBe(mine.body.data.unreadCount);

    await as(userToken, request(app).patch('/api/notifications/read-all'));
    mine = await as(userToken, request(app).get('/api/notifications/my'));
    expect(mine.body.data.unreadCount).toBe(0);
    expect(mine.body.data.notifications.every(n => n.read)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('Idempotence, relances et données renvoyées', () => {
  test('un double envoi ne crée qu\'un seul don', async () => {
    const user = await newUser();
    const token = user.generateAuthToken();
    const body = { amount: 7000, currency: 'XOF', category: 'don_ponctuel', type: 'one_time', paymentMethod: 'moneyfusion' };

    const first = await as(token, request(app).post('/api/donations')).send(body);
    const second = await as(token, request(app).post('/api/donations')).send(body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data.donation.id).toBe(first.body.data.donation.id);

    const [a, b] = await Promise.all([
      as(token, request(app).post('/api/donations')).set('Idempotency-Key', 'cle-1').send({ ...body, amount: 9000 }),
      as(token, request(app).post('/api/donations')).set('Idempotency-Key', 'cle-1').send({ ...body, amount: 9000 })
    ]);
    expect(a.body.data.donation.id).toBe(b.body.data.donation.id);
    expect(await Donation.countDocuments({ user: user._id })).toBe(2);
  });

  test('les fournisseurs non intégrés sont refusés à l\'initialisation', async () => {
    const user = await newUser();
    const donation = await helpers.createDonation(Donation, user);
    const res = await as(user.generateAuthToken(), request(app).post('/api/payments/initialize'))
      .send({ donationId: String(donation._id), provider: 'orange_money', paymentMethod: 'mobile_money' });
    expect(res.status).toBe(400);
  });

  test('les moyens de paiement se pilotent par variables d\'environnement', async () => {
    const saved = { mf: process.env.MONEYFUSION_ENABLED, gp: process.env.GENIUSPAY_ENABLED };
    try {
      delete process.env.MONEYFUSION_ENABLED;
      delete process.env.GENIUSPAY_ENABLED;
      let res = await request(app).get('/api/payments/providers');
      expect(res.status).toBe(200);
      const byKey = (r) => Object.fromEntries(r.body.data.providers.map(p => [p.value, p.enabled]));
      expect(byKey(res)).toEqual({ moneyfusion: true, geniuspay: false });

      process.env.MONEYFUSION_ENABLED = 'false';
      process.env.GENIUSPAY_ENABLED = 'true';
      res = await request(app).get('/api/payments/providers');
      expect(byKey(res)).toEqual({ moneyfusion: false, geniuspay: true });

      const user = await newUser();
      const donation = await helpers.createDonation(Donation, user);
      const init = await as(user.generateAuthToken(), request(app).post('/api/payments/initialize'))
        .send({ donationId: String(donation._id), provider: 'moneyfusion', paymentMethod: 'moneyfusion' });
      expect(init.status).toBe(503);
      expect(init.body.code).toBe('PROVIDER_DISABLED');
      expect(init.body.error).toContain('GeniusPay');
    } finally {
      if (saved.mf === undefined) delete process.env.MONEYFUSION_ENABLED; else process.env.MONEYFUSION_ENABLED = saved.mf;
      if (saved.gp === undefined) delete process.env.GENIUSPAY_ENABLED; else process.env.GENIUSPAY_ENABLED = saved.gp;
    }
  });

  test('une échéance impayée est relancée à J+3 puis J+7, jamais plus', async () => {
    const user = await newUser();
    const parent = await helpers.createDonation(Donation, user, {
      type: 'recurring', category: 'don_mensuel', status: 'completed',
      recurring: { frequency: 'monthly', dayOfMonth: 1, startDate: new Date(), nextPaymentDate: new Date(Date.now() + 20 * 86400000), isActive: true }
    });
    const occurrence = await helpers.createDonation(Donation, user, { recurringParent: parent._id, occurrenceNumber: 1 });
    const age = (days) => Donation.collection.updateOne({ _id: occurrence._id }, { $set: { createdAt: new Date(Date.now() - days * 86400000) } });
    const mails = () => helpers.emails.filter(e => e.to === user.email).length;
    const before = mails();

    await age(1);
    await recurring.remindUnpaidOccurrences();
    expect(mails()).toBe(before);

    await age(4);
    await recurring.remindUnpaidOccurrences();
    await recurring.remindUnpaidOccurrences();
    expect(mails()).toBe(before + 1);

    await age(8);
    await recurring.remindUnpaidOccurrences();
    await recurring.remindUnpaidOccurrences();
    expect(mails()).toBe(before + 2);
  });

  test('le donateur ne reçoit pas les données techniques de son paiement', async () => {
    const user = await newUser();
    const donation = await helpers.createDonation(Donation, user);
    const payment = await helpers.createMoneyFusionPayment(Payment, user, donation);
    const doc = await Payment.findById(payment._id);
    doc.addWebhook('moneyfusion', 'payment_pending', 'evt', { secretPayload: 'ne-pas-exposer' });
    doc.set('moneyfusion.apiResponse', { secretPayload: 'ne-pas-exposer' });
    await doc.save();

    const mine = await as(user.generateAuthToken(), request(app).get(`/api/payments/${payment._id}`));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toContain('ne-pas-exposer');
    expect(mine.body.data.payment.moneyfusion.token).toBe(payment.moneyfusion.token);

    const list = await as(user.generateAuthToken(), request(app).get('/api/payments'));
    expect(JSON.stringify(list.body)).not.toContain('ne-pas-exposer');
  });

  test('supprimer son compte efface les données personnelles et garde les dons', async () => {
    const user = await newUser({ firstName: 'Mariam', lastName: 'Diallo' });
    const { token } = await login(user.email);
    await helpers.createDonation(Donation, user, { status: 'completed', message: 'Pour ma famille' });

    const res = await as(token, request(app).delete('/api/users/account')).send({ password: 'Abcdefg1', confirmation: 'DELETE' });
    expect(res.status).toBe(200);

    const after = await User.findById(user._id);
    expect(after.isActive).toBe(false);
    expect([after.firstName, after.lastName]).toEqual(['Compte', 'supprimé']);
    expect(after.email).not.toBe(user.email);
    expect(after.phone).toBe('0000000000');
    expect((await as(token, request(app).get('/api/auth/me'))).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: 'Abcdefg1' })).status).toBe(401);

    const donations = await Donation.find({ user: user._id });
    expect(donations).toHaveLength(1);
    expect(donations[0].message).toBeUndefined();
  });

  test('le rapport de rapprochement signale les incohérences', async () => {
    const treasurerToken = (await newUser({ role: 'treasurer' })).generateAuthToken();
    const user = await newUser();
    // Paiement complété dont le don est resté en attente
    const donation = await helpers.createDonation(Donation, user);
    const payment = await helpers.createMoneyFusionPayment(Payment, user, donation, { status: 'completed', transaction: { completedAt: new Date() } });

    const res = await as(treasurerToken, request(app).get('/api/payments/reconciliation?days=1'));
    expect(res.status).toBe(200);
    const report = res.body.data;
    expect(report.anomalies.paidWithoutDonation.some(a => String(a.paymentId) === String(payment._id))).toBe(true);
    expect(report.totalsByProvider.find(t => t.provider === 'moneyfusion' && t.currency === 'XOF').count).toBeGreaterThan(0);

    const forbidden = await as(user.generateAuthToken(), request(app).get('/api/payments/reconciliation'));
    expect(forbidden.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
describe('Callback mobile et erreurs', () => {
  test('le deep link est limité aux schémas de l\'application', async () => {
    const evil = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: 'abc', statut: 'paid', deepLink: 'javascript:alert(document.cookie)//' });
    expect(evil.text).not.toContain('javascript:alert');

    const injected = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: "x';alert(1);//</script><script>alert(2)</script>", statut: 'paid' });
    expect(injected.text).not.toContain("';alert(1)");
    expect(injected.text).not.toContain('<script>alert(2)');

    const expo = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: 'abc', statut: 'paid', token: 'tok9', deepLink: 'exp://192.168.1.10:8081/--/payment/return?donationId=abc' });
    expect(expo.text).toContain('exp://192.168.1.10:8081/--/payment/return?donationId=abc\\u0026status=completed\\u0026transactionId=tok9');
  });

  test('retour mobile inchangé : page de retour vers l\'app (prod, Android, sans deep link)', async () => {
    // App en production (MoneyFusion / GeniusPay renvoient vers cette page avec le deep link de l'app)
    const deepLink = 'partenairemagb://payment/return?donationId=abc&status=pending';
    const prod = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: 'abc', statut: 'paid', token: 'tok2', deepLink });
    expect(prod.status).toBe(200);
    expect(prod.text).toContain('partenairemagb://payment/return?donationId=abc\\u0026status=completed\\u0026transactionId=tok2');
    expect(prod.text).toContain("Retourner à l'application");

    // Android : lien intent:// avec le schéma exact et le paquet de l'app
    const android = await request(app).get('/api/payments/mobile-callback')
      .set('User-Agent', 'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile')
      .query({ donationId: 'abc', status: 'completed', provider: 'geniuspay', deepLink });
    expect(android.status).toBe(200);
    expect(android.text).toContain('intent://payment/return?donationId=abc\\u0026status=completed#Intent;scheme=partenaireMagb;package=com.ericsou.PartenaireMAGB;end');

    // Sans deep link (anciennes versions de l'app) : deep link de production construit par le serveur
    const legacy = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: 'abc', statut: 'paid' });
    expect(legacy.status).toBe(200);
    expect(legacy.text).toContain('partenaireMagb://payment/return?donationId=abc\\u0026status=completed');
  });

  test('retour web après paiement : redirection vers nos sites uniquement', async () => {
    const site = require('../utils/webOrigins').allowedWebOrigins()[2];
    const web = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: 'abc', statut: 'paid', token: 'tok1', deepLink: `${site}/paiements/callback` });
    expect(web.status).toBe(302);
    expect(web.headers.location).toBe(`${site}/paiements/callback?donationId=abc&status=completed&transactionId=tok1`);

    const evil = await request(app).get('/api/payments/mobile-callback')
      .query({ donationId: 'abc', statut: 'paid', deepLink: 'https://evil.example/paiements/callback' });
    expect(evil.status).toBe(200);
    expect(evil.text).not.toContain('evil.example');
  });

  test('JSON invalide : 400 ; origine CORS refusée : 403', async () => {
    const badJson = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{bad json');
    const badOrigin = await request(app).get('/api/payments').set('Origin', 'https://evil.example');

    expect(badJson.status).toBe(400);
    expect(badOrigin.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
describe('Collectes (crowdfunding)', () => {
  const Campaign = require('../models/Campaign');
  const campaignService = require('../services/campaignService');

  const confirm = async (Payment, donation, user) => {
    const p = await helpers.createMoneyFusionPayment(Payment, user, donation);
    return completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });
  };

  test('l\'admin lance une collecte ; elle se ferme seule à l\'objectif et garde le surplus', async () => {
    const adminToken = (await newUser({ role: 'admin' })).generateAuthToken();
    const alice = await newUser();
    const bob = await newUser();

    // Seul un admin peut créer
    const forbidden = await as(alice.generateAuthToken(), request(app).post('/api/campaigns'))
      .send({ title: 'Toiture', goalAmount: 10000 });
    expect(forbidden.status).toBe(403);

    const created = await as(adminToken, request(app).post('/api/campaigns'))
      .send({ title: 'Toiture du temple', description: 'Refaire la toiture', goalAmount: 10000, minDonation: 1000 });
    expect(created.status).toBe(201);
    expect(created.body.data.campaign.status).toBe('draft');
    const id = created.body.data.campaign.id;

    // Un brouillon n'est pas visible des fidèles
    const hidden = await as(alice.generateAuthToken(), request(app).get(`/api/campaigns/${id}`));
    expect(hidden.status).toBe(404);

    const launched = await as(adminToken, request(app).post(`/api/campaigns/${id}/launch`));
    expect(launched.body.data.campaign.status).toBe('active');

    // Don sous le minimum refusé ; don récurrent refusé
    const tooSmall = await as(alice.generateAuthToken(), request(app).post('/api/donations'))
      .send({ amount: 500, currency: 'XOF', category: 'don_ponctuel', type: 'one_time', paymentMethod: 'moneyfusion', campaign: id });
    expect(tooSmall.status).toBe(400);

    const d1 = await as(alice.generateAuthToken(), request(app).post('/api/donations'))
      .send({ amount: 6000, currency: 'XOF', category: 'don_ponctuel', type: 'one_time', paymentMethod: 'moneyfusion', campaign: id });
    expect(d1.status).toBe(201);

    // Don de Bob créé AVANT la fermeture : son paiement confirmé après comptera (surplus)
    const bobDonation = await helpers.createDonation(Donation, bob, { amount: 7000, campaign: id });

    await confirm(Payment, await Donation.findById(d1.body.data.donation.id), alice);
    let c = await Campaign.findById(id);
    expect([c.raisedAmount, c.status]).toEqual([6000, 'active']);

    await confirm(Payment, bobDonation, bob);
    c = await Campaign.findById(id);
    expect(c.status).toBe('reached');
    expect(c.raisedAmount).toBe(13000);
    expect(c.surplus).toBe(3000);
    expect([c.donationsCount, c.contributorsCount]).toEqual([2, 2]);

    // Notification « Objectif atteint » envoyée à tous
    const notifs = await as(alice.generateAuthToken(), request(app).get('/api/notifications/my'));
    expect(notifs.body.data.notifications.some(n => n.type === 'campaign' && n.titre.startsWith('Objectif atteint'))).toBe(true);

    // Plus de nouveau don ni de nouveau paiement
    const closedDonation = await as(alice.generateAuthToken(), request(app).post('/api/donations'))
      .send({ amount: 2000, currency: 'XOF', category: 'don_ponctuel', type: 'one_time', paymentMethod: 'moneyfusion', campaign: id });
    expect(closedDonation.status).toBe(409);
    expect(closedDonation.body.code).toBe('CAMPAIGN_CLOSED');

    const lateDonation = await helpers.createDonation(Donation, alice, { amount: 2000, campaign: id });
    const lateInit = await as(alice.generateAuthToken(), request(app).post('/api/payments/initialize'))
      .send({ donationId: String(lateDonation._id), provider: 'moneyfusion', paymentMethod: 'moneyfusion' });
    expect(lateInit.status).toBe(409);

    // Contributeurs publics : prénom + initiale
    const detail = await as(bob.generateAuthToken(), request(app).get(`/api/campaigns/${id}`));
    expect(detail.body.data.contributors).toHaveLength(2);
    expect(detail.body.data.contributors.every(x => /^\S+ \S\.$|^Anonyme$/.test(x.name))).toBe(true);

    // Suivi admin
    const contributions = await as(adminToken, request(app).get(`/api/campaigns/${id}/contributions`));
    expect(contributions.status).toBe(200);
    expect(contributions.body.data.contributions.length).toBeGreaterThanOrEqual(3);
  });

  test('une collecte échue se ferme au passage du cron ; relever l\'objectif rouvre une collecte atteinte', async () => {
    const admin = await newUser({ role: 'admin' });
    const user = await newUser();

    const expiring = await Campaign.create({ title: 'Échue', goalAmount: 50000, status: 'active', startedAt: new Date(), endsAt: new Date(Date.now() + 60000) });
    await Campaign.updateOne({ _id: expiring._id }, { $set: { endsAt: new Date(Date.now() - 1000) } });
    await campaignService.closeExpiredCampaigns();
    const e = await Campaign.findById(expiring._id);
    expect([e.status, e.closedReason]).toEqual(['ended', 'end_date']);

    const reached = await Campaign.create({ title: 'Atteinte', goalAmount: 5000, status: 'active', startedAt: new Date() });
    await confirm(Payment, await helpers.createDonation(Donation, user, { amount: 5000, campaign: reached._id }), user);
    expect((await Campaign.findById(reached._id)).status).toBe('reached');

    const reopened = await as(admin.generateAuthToken(), request(app).put(`/api/campaigns/${reached._id}`)).send({ goalAmount: 20000 });
    expect(reopened.body.data.campaign.status).toBe('active');

    const closed = await as(admin.generateAuthToken(), request(app).post(`/api/campaigns/${reached._id}/close`));
    expect(closed.body.data.campaign.status).toBe('ended');
  });
});

// ---------------------------------------------------------------------------
describe('Archanges du RIA', () => {
  const ArchangeCommitment = require('../models/ArchangeCommitment');
  const archange = require('../services/archangeService');
  const Notification = require('../models/Notification');
  const DAY = 24 * 3600 * 1000;

  const pay = async (user, donationId) => {
    const donation = await Donation.findById(donationId);
    const p = await helpers.createMoneyFusionPayment(Payment, user, donation);
    await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });
  };

  test('400 000 répartis en versements entiers égaux (1 à 5 mois)', () => {
    expect(archange.splitAmount(400000, 3)).toEqual([133333, 133333, 133334]);
    for (const n of [1, 2, 3, 4, 5]) {
      const parts = archange.splitAmount(400000, n);
      expect(parts).toHaveLength(n);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(400000);
    }
    expect(archange.planOptions().map(p => p.installmentAmount)).toEqual([400000, 200000, 133333, 100000, 80000]);
  });

  test('inscription en Archange, choix du plan, paiement des versements jusqu\'à « complété »', async () => {
    const reg = await request(app).post('/api/auth/register').send({
      firstName: 'Gabriel', lastName: 'Kone', email: 'gabriel.archange@example.com',
      phone: '0700000777', password: 'Abcdefg1', country: 'CI', city: 'Abidjan', partnerType: 'archange'
    });
    expect(reg.status).toBe(201);
    expect(reg.body.data.user.partnerType).toBe('archange');
    const token = reg.body.data.token;
    const user = await User.findOne({ email: 'gabriel.archange@example.com' });

    const before = await as(token, request(app).get('/api/partnership/me'));
    expect(before.body.data.needsPlan).toBe(true);

    const plan = await as(token, request(app).post('/api/partnership/commitments').send({ months: 2 }));
    expect(plan.status).toBe(201);
    const current = plan.body.data.current;
    expect(current.installmentsCount).toBe(2);
    expect(current.installments.map(i => i.amount)).toEqual([200000, 200000]);
    expect(plan.body.data.needsPlan).toBe(false);

    const donations = await Donation.find({ archangeCommitment: current.id }).sort({ installmentNumber: 1 });
    expect(donations.map(d => [d.category, d.status, d.amount])).toEqual([
      ['archange_ria', 'pending', 200000], ['archange_ria', 'pending', 200000]
    ]);

    // Un seul engagement par année
    const again = await as(token, request(app).post('/api/partnership/commitments').send({ months: 1 }));
    expect(again.status).toBe(409);

    await pay(user, donations[0]._id);
    let c = await ArchangeCommitment.findById(current.id);
    expect([c.paidAmount, c.status]).toEqual([200000, 'active']);

    await pay(user, donations[1]._id);
    // Une confirmation en double ne compte pas deux fois
    await archange.recordInstallmentPaid(await Donation.findById(donations[1]._id));
    c = await ArchangeCommitment.findById(current.id);
    expect([c.paidAmount, c.status]).toEqual([400000, 'completed']);
    expect(await Notification.exists({ recipients: user._id, title: 'Contribution annuelle complète 🎉' })).toBeTruthy();
  });

  test('versement en retard : statut « en retard », relance unique par passage, il reste Archange', async () => {
    const user = await newUser();
    await archange.setPartnerType(user._id, 'archange', { months: 1 });
    const c = await ArchangeCommitment.findOne({ user: user._id });
    const later = new Date(c.installments[0].dueDate.getTime() + 2 * DAY);

    const first = await archange.processDue(later);
    expect(first.reminded).toBeGreaterThanOrEqual(1);
    const second = await archange.processDue(later);
    const fresh = await ArchangeCommitment.findById(c._id);
    expect(fresh.status).toBe('overdue');
    expect(fresh.installments[0].remindersSent).toBe(1);
    expect(second.reminded).toBe(0);
    expect((await User.findById(user._id)).partnerType).toBe('archange');
    expect(await Notification.exists({ recipients: user._id, title: 'Versement Archange en retard' })).toBeTruthy();

    // Payer le retard : l'engagement est complété
    await pay(user, fresh.installments[0].donation);
    expect((await ArchangeCommitment.findById(c._id)).status).toBe('completed');
  });

  test('date anniversaire : invitation à rechoisir un plan, nouvelle année à la suite', async () => {
    const user = await newUser();
    await archange.setPartnerType(user._id, 'archange', { months: 1 });
    const c = await ArchangeCommitment.findOne({ user: user._id });
    const afterYear = new Date(c.periodEnd.getTime() + DAY);

    await archange.processDue(afterYear);
    expect((await archange.processDue(afterYear)).renewals).toBe(0);
    // Une seule invitation pour cet Archange (les autres engagements du jeu de test sont aussi échus)
    expect(await Notification.countDocuments({ recipients: user._id, title: "Nouvelle année d'Archange" })).toBe(1);
    expect((await archange.getStatus(user._id, afterYear)).needsPlan).toBe(true);

    const next = await archange.createCommitment(await User.findById(user._id), 5, { now: afterYear });
    expect(next.periodStart.getTime()).toBe(c.periodEnd.getTime());
    expect(next.installments.map(i => i.amount)).toEqual([80000, 80000, 80000, 80000, 80000]);
  });

  test('repasser Partenaire Ordinaire annule les versements impayés', async () => {
    const user = await newUser();
    const token = user.generateAuthToken();
    const res = await as(token, request(app).put('/api/partnership/type').send({ type: 'archange', months: 3 }));
    expect(res.status).toBe(200);
    expect(res.body.data.current.installments).toHaveLength(3);

    const back = await as(token, request(app).put('/api/partnership/type').send({ type: 'ordinaire' }));
    expect(back.body.data.partnerType).toBe('ordinaire');
    expect(back.body.data.current).toBeNull();
    const statuses = (await Donation.find({ user: user._id, category: 'archange_ria' })).map(d => d.status);
    expect(statuses).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  test('administration : liste des Archanges réservée au staff ; catégorie interdite aux dons manuels', async () => {
    const user = await newUser();
    await archange.setPartnerType(user._id, 'archange', { months: 4 });
    const admin = await newUser({ role: 'admin' });

    const list = await as(admin.generateAuthToken(), request(app).get('/api/partnership/admin/archanges'));
    expect(list.status).toBe(200);
    const row = list.body.data.archanges.find(r => r.user.id === String(user._id));
    expect(row.state).toBe('active');
    expect(row.current.installments).toHaveLength(4);
    expect(list.body.data.summary.total).toBeGreaterThan(0);

    const denied = await as(user.generateAuthToken(), request(app).get('/api/partnership/admin/archanges'));
    expect(denied.status).toBe(403);

    const manual = await as(user.generateAuthToken(), request(app).post('/api/donations').send({
      amount: 400000, currency: 'XOF', category: 'archange_ria', type: 'one_time', paymentMethod: 'moneyfusion'
    }));
    expect(manual.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe('Badges', () => {
  const Notification = require('../models/Notification');
  const badges = require('../services/badgeService');

  const pay = async (user, extra = {}) => {
    const donation = await helpers.createDonation(Donation, user, extra);
    const p = await helpers.createMoneyFusionPayment(Payment, user, donation);
    await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });
  };
  const badgeNotifs = (user) => Notification.countDocuments({ recipients: user._id, 'data.badge': { $exists: true } });

  test('premier don confirmé : badge « Premier don » attribué une seule fois, avec notification', async () => {
    const user = await newUser();
    await pay(user);
    let fresh = await User.findById(user._id);
    expect(fresh.badges.map(b => b.code)).toEqual(['premier_don']);
    expect(await badgeNotifs(user)).toBe(1);

    await pay(user);
    await badges.evaluateBadges(user._id);
    fresh = await User.findById(user._id);
    expect(fresh.badges.filter(b => b.code === 'premier_don')).toHaveLength(1);
    expect(await badgeNotifs(user)).toBe(1);
  });

  test('palier Bronze dépassé : badge Bronze', async () => {
    const user = await newUser();
    await pay(user, { amount: 300001 });
    const codes = (await User.findById(user._id)).badges.map(b => b.code);
    expect(codes).toEqual(expect.arrayContaining(['premier_don', 'bronze']));
    expect(codes).not.toContain('argent');
  });

  test('GET /api/badges/me : catalogue, progression et rattrapage silencieux des anciens comptes', async () => {
    const user = await newUser({ donationCount: 4, totalDonations: 20000 });
    const res = await as(user.generateAuthToken(), request(app).get('/api/badges/me'));
    expect(res.status).toBe(200);
    const byCode = Object.fromEntries(res.body.data.badges.map(b => [b.code, b]));
    expect(byCode.premier_don.earned).toBe(true);
    expect(byCode.fidele.earned).toBe(false);
    expect(byCode.fidele.progress).toMatchObject({ current: 4, target: 10, percent: 40 });
    expect(res.body.data.earnedCount).toBe(1);
    expect(res.body.data.total).toBe(badges.BADGES.length);
    expect(await badgeNotifs(user)).toBe(0); // rattrapage sans notification
  });

  test('devenir Archange puis régler l\'année : badges « Archange du RIA » et « Engagement honoré »', async () => {
    const user = await newUser();
    const token = user.generateAuthToken();
    const res = await as(token, request(app).put('/api/partnership/type').send({ type: 'archange', months: 1 }));
    expect(res.status).toBe(200);
    expect((await User.findById(user._id)).badges.map(b => b.code)).toContain('archange');

    const donationId = res.body.data.current.installments[0].donationId;
    const donation = await Donation.findById(donationId);
    const p = await helpers.createMoneyFusionPayment(Payment, user, donation);
    await completion.completePayment(await Payment.findById(p._id).populate('user donation'), { source: 'test' });

    const codes = (await User.findById(user._id)).badges.map(b => b.code);
    expect(codes).toEqual(expect.arrayContaining(['archange', 'engagement_honore', 'premier_don', 'bronze']));
  });
});
