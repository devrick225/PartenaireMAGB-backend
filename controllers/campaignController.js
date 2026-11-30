const mongoose = require('mongoose');
const { validationResult } = require('express-validator');
const Campaign = require('../models/Campaign');
const Donation = require('../models/Donation');
const cloudinaryService = require('../services/cloudinaryService');
const campaignService = require('../services/campaignService');

const VIEW_ROLES = ['admin', 'treasurer', 'moderator'];
const PUBLIC_STATUSES = ['active', 'reached', 'ended'];

const canViewAll = (user) => !!user && VIEW_ROLES.includes(user.role);

const invalid = (res, req) => {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ success: false, error: errors.array()[0]?.msg || 'Données invalides', details: errors.array() });
  return true;
};

const validationMessage = (error) => Object.values(error.errors || {})[0]?.message || 'Données invalides';

const serialize = (c) => ({
  id: c._id,
  title: c.title,
  description: c.description,
  coverImage: c.coverImage?.url || null,
  goalAmount: c.goalAmount,
  currency: c.currency,
  minDonation: c.minDonation,
  raisedAmount: c.raisedAmount,
  donationsCount: c.donationsCount,
  contributorsCount: c.contributorsCount,
  progress: c.progress,
  surplus: c.surplus,
  status: c.status,
  acceptsDonations: c.acceptsDonations(),
  startedAt: c.startedAt,
  endsAt: c.endsAt,
  closedAt: c.closedAt,
  closedReason: c.closedReason,
  createdAt: c.createdAt,
});

const findCampaign = async (id) => (mongoose.Types.ObjectId.isValid(id) ? Campaign.findById(id) : null);

// GET /api/campaigns — collectes visibles (staff : toutes avec ?all=true)
const listCampaigns = async (req, res) => {
  try {
    const showAll = req.query.all === 'true' && canViewAll(req.user);
    const filter = showAll ? {} : { status: { $in: PUBLIC_STATUSES } };
    if (req.query.status) {
      const requested = String(req.query.status).split(',');
      filter.status = { $in: showAll ? requested : requested.filter((s) => PUBLIC_STATUSES.includes(s)) };
    }
    const campaigns = await Campaign.find(filter).sort({ createdAt: -1 }).limit(100);
    // Les collectes actives d'abord, puis les plus récentes
    const order = { active: 0, reached: 1, ended: 2, draft: 3, cancelled: 4 };
    campaigns.sort((a, b) => (order[a.status] - order[b.status]) || (b.createdAt - a.createdAt));
    res.json({ success: true, data: { campaigns: campaigns.map(serialize) } });
  } catch (error) {
    console.error('Erreur listCampaigns:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la récupération des collectes' });
  }
};

// GET /api/campaigns/:id — détail + derniers contributeurs
const getCampaign = async (req, res) => {
  try {
    const campaign = await findCampaign(req.params.id);
    if (!campaign || (!PUBLIC_STATUSES.includes(campaign.status) && !canViewAll(req.user))) {
      return res.status(404).json({ success: false, error: 'Collecte introuvable' });
    }
    const contributors = await campaignService.getRecentContributors(campaign._id, 10);
    res.json({ success: true, data: { campaign: serialize(campaign), contributors } });
  } catch (error) {
    console.error('Erreur getCampaign:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la récupération de la collecte' });
  }
};

// POST /api/campaigns — créer (brouillon, ou lancée directement avec launch=true)
const createCampaign = async (req, res) => {
  try {
    if (invalid(res, req)) return;
    const { title, description, goalAmount, minDonation, endsAt, launch } = req.body;

    if (endsAt && new Date(endsAt) <= new Date()) {
      return res.status(400).json({ success: false, error: 'La date de fin doit être dans le futur' });
    }

    const campaign = await Campaign.create({
      title,
      description,
      goalAmount,
      minDonation: minDonation || 200,
      endsAt: endsAt || undefined,
      createdBy: req.user._id,
      ...(launch ? { status: 'active', startedAt: new Date() } : {}),
    });

    if (launch) await campaignService.announceLaunch(campaign);
    res.status(201).json({
      success: true,
      message: launch ? 'Collecte lancée' : 'Collecte créée en brouillon',
      data: { campaign: serialize(campaign) },
    });
  } catch (error) {
    console.error('Erreur createCampaign:', error);
    const isValidation = error.name === 'ValidationError';
    res.status(isValidation ? 400 : 500).json({
      success: false,
      error: isValidation ? validationMessage(error) : 'Erreur lors de la création de la collecte',
    });
  }
};

// PUT /api/campaigns/:id — modifier (titre, description, objectif, minimum, date de fin)
const updateCampaign = async (req, res) => {
  try {
    if (invalid(res, req)) return;
    const campaign = await findCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, error: 'Collecte introuvable' });
    if (['ended', 'cancelled'].includes(campaign.status)) {
      return res.status(409).json({ success: false, error: 'Une collecte terminée ne peut plus être modifiée' });
    }

    const { title, description, goalAmount, minDonation, endsAt } = req.body;
    if (title !== undefined) campaign.title = title;
    if (description !== undefined) campaign.description = description;
    if (minDonation !== undefined) campaign.minDonation = minDonation;
    if (goalAmount !== undefined) campaign.goalAmount = goalAmount;
    if (endsAt !== undefined) {
      if (endsAt && new Date(endsAt) <= new Date()) {
        return res.status(400).json({ success: false, error: 'La date de fin doit être dans le futur' });
      }
      campaign.endsAt = endsAt || undefined;
    }

    // Objectif relevé au-dessus du montant collecté : la collecte atteinte se rouvre
    if (campaign.status === 'reached' && campaign.raisedAmount < campaign.goalAmount) {
      campaign.status = 'active';
      campaign.closedAt = undefined;
      campaign.closedReason = null;
    }
    await campaign.save();

    // Objectif abaissé sous le montant déjà collecté : fermeture immédiate
    if (campaign.status === 'active' && campaign.raisedAmount >= campaign.goalAmount) {
      await campaignService.closeCampaign(campaign._id, 'goal_reached');
    }

    const fresh = await Campaign.findById(campaign._id);
    res.json({ success: true, message: 'Collecte mise à jour', data: { campaign: serialize(fresh) } });
  } catch (error) {
    console.error('Erreur updateCampaign:', error);
    const isValidation = error.name === 'ValidationError';
    res.status(isValidation ? 400 : 500).json({
      success: false,
      error: isValidation ? validationMessage(error) : 'Erreur lors de la mise à jour de la collecte',
    });
  }
};

// POST /api/campaigns/:id/launch — brouillon → active
const launchCampaign = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: 'Collecte introuvable' });
    }
    const launched = await Campaign.findOneAndUpdate(
      { _id: req.params.id, status: 'draft', $or: [{ endsAt: null }, { endsAt: { $gt: new Date() } }] },
      { $set: { status: 'active', startedAt: new Date() } },
      { new: true }
    );
    if (!launched) {
      return res.status(409).json({ success: false, error: 'Seul un brouillon dont la date de fin n\'est pas passée peut être lancé' });
    }
    await campaignService.announceLaunch(launched);
    res.json({ success: true, message: 'Collecte lancée', data: { campaign: serialize(launched) } });
  } catch (error) {
    console.error('Erreur launchCampaign:', error);
    res.status(500).json({ success: false, error: 'Erreur lors du lancement de la collecte' });
  }
};

// POST /api/campaigns/:id/close — clôture manuelle (active → ended) ; brouillon → annulé
const closeCampaign = async (req, res) => {
  try {
    const campaign = await findCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, error: 'Collecte introuvable' });

    if (campaign.status === 'draft') {
      campaign.status = 'cancelled';
      campaign.closedAt = new Date();
      campaign.closedReason = 'manual';
      await campaign.save();
      return res.json({ success: true, message: 'Brouillon annulé', data: { campaign: serialize(campaign) } });
    }

    const closed = await campaignService.closeCampaign(campaign._id, 'manual');
    if (!closed) return res.status(409).json({ success: false, error: 'Cette collecte n\'est pas en cours' });
    res.json({ success: true, message: 'Collecte clôturée', data: { campaign: serialize(closed) } });
  } catch (error) {
    console.error('Erreur closeCampaign:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la clôture de la collecte' });
  }
};

// POST /api/campaigns/:id/cover — image de couverture (multipart, champ « cover »)
const uploadCover = async (req, res) => {
  try {
    const campaign = await findCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, error: 'Collecte introuvable' });
    if (!req.file) return res.status(400).json({ success: false, error: 'Aucune image reçue' });

    const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
    const result = await cloudinaryService.uploadImage(dataUri, {
      folder: 'partenaire-magb/campaigns',
      transformation: [{ width: 1200, height: 630, crop: 'fill', gravity: 'auto' }, { quality: 'auto:good' }],
    });

    const previous = campaign.coverImage?.publicId;
    campaign.coverImage = { url: result.secure_url || result.url, publicId: result.public_id };
    await campaign.save();
    if (previous && previous !== result.public_id) {
      cloudinaryService.deleteImage(previous).catch(() => {});
    }
    res.json({ success: true, message: 'Image mise à jour', data: { campaign: serialize(campaign) } });
  } catch (error) {
    console.error('Erreur uploadCover:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de l\'envoi de l\'image' });
  }
};

// GET /api/campaigns/:id/contributions — suivi détaillé (staff)
const getContributions = async (req, res) => {
  try {
    const campaign = await findCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, error: 'Collecte introuvable' });

    const donations = await Donation.find({ campaign: campaign._id })
      .sort({ createdAt: -1 })
      .limit(500)
      .populate('user', 'firstName lastName email phone')
      .select('amount currency status isAnonymous paymentMethod createdAt user receipt');

    res.json({
      success: true,
      data: {
        campaign: serialize(campaign),
        contributions: donations.map((d) => ({
          id: d._id,
          amount: d.amount,
          currency: d.currency,
          status: d.status,
          isAnonymous: d.isAnonymous,
          paymentMethod: d.paymentMethod,
          receiptNumber: d.receipt?.number,
          createdAt: d.createdAt,
          user: d.user
            ? { id: d.user._id, name: `${d.user.firstName} ${d.user.lastName}`, email: d.user.email, phone: d.user.phone }
            : null,
        })),
      },
    });
  } catch (error) {
    console.error('Erreur getContributions:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la récupération des contributions' });
  }
};

module.exports = {
  listCampaigns,
  getCampaign,
  createCampaign,
  updateCampaign,
  launchCampaign,
  closeCampaign,
  uploadCover,
  getContributions,
};
