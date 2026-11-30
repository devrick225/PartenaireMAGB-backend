const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { authenticateToken, authorizeRoles } = require('../middleware/auth');
const archangeService = require('../services/archangeService');

const router = express.Router();

const validate = (req, res) => {
  const errors = validationResult(req);
  if (errors.isEmpty()) return true;
  res.status(400).json({ success: false, error: errors.array()[0].msg, details: errors.array() });
  return false;
};

const handleError = (res, error, fallback) => {
  if (error instanceof archangeService.ArchangeError) {
    return res.status(error.status).json({ success: false, code: error.code, error: error.message });
  }
  console.error(fallback, error);
  return res.status(500).json({ success: false, error: fallback });
};

const typeRules = [
  body('type').isIn(['ordinaire', 'archange']).withMessage('Type de partenaire invalide'),
  body('months').optional({ nullable: true }).isInt({ min: 1, max: 5 }).withMessage('Choisissez un plan de 1 à 5 mois').toInt(),
  body('paymentMethod').optional().isIn(['moneyfusion', 'geniuspay']).withMessage('Moyen de paiement invalide'),
];

// @route   GET /api/partnership/me
// @desc    Type de partenaire, engagement Archange de l'année, plans disponibles
router.get('/me', authenticateToken, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: await archangeService.getStatus(req.user.id) });
  } catch (error) {
    handleError(res, error, 'Erreur lors du chargement du partenariat');
  }
});

// @route   PUT /api/partnership/type
// @desc    Choisir son type : « ordinaire » ou « archange » (+ plan de 1 à 5 mois)
router.put('/type', authenticateToken, typeRules, async (req, res) => {
  if (!validate(req, res)) return;
  try {
    const data = await archangeService.setPartnerType(req.user.id, req.body.type, {
      months: req.body.months,
      paymentMethod: req.body.paymentMethod
    });
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Erreur lors du changement de type de partenaire');
  }
});

// @route   POST /api/partnership/commitments
// @desc    Choisir le plan de l'année (première adhésion ou date anniversaire)
router.post('/commitments', authenticateToken, [
  body('months').isInt({ min: 1, max: 5 }).withMessage('Choisissez un plan de 1 à 5 mois').toInt(),
  body('paymentMethod').optional().isIn(['moneyfusion', 'geniuspay']).withMessage('Moyen de paiement invalide'),
], async (req, res) => {
  if (!validate(req, res)) return;
  try {
    const User = require('../models/User');
    const user = await User.findById(req.user.id);
    await archangeService.createCommitment(user, req.body.months, { paymentMethod: req.body.paymentMethod });
    res.status(201).json({ success: true, data: await archangeService.getStatus(user) });
  } catch (error) {
    handleError(res, error, "Erreur lors de l'enregistrement de l'engagement");
  }
});

// @route   GET /api/partnership/admin/archanges
// @desc    Liste des Archanges du RIA et de leur engagement (filtre : active, completed, overdue, needs_plan)
router.get('/admin/archanges', authenticateToken, authorizeRoles('admin', 'treasurer'), [
  query('status').optional().isIn(['active', 'completed', 'overdue', 'needs_plan']).withMessage('Filtre invalide'),
], async (req, res) => {
  if (!validate(req, res)) return;
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: await archangeService.listArchanges({ status: req.query.status }) });
  } catch (error) {
    handleError(res, error, 'Erreur lors du chargement des Archanges');
  }
});

// @route   PUT /api/partnership/admin/users/:id/type
// @desc    L'admin change le type de partenaire d'un utilisateur
router.put('/admin/users/:id/type', authenticateToken, authorizeRoles('admin'), [
  param('id').isMongoId().withMessage('Utilisateur invalide'),
  ...typeRules,
], async (req, res) => {
  if (!validate(req, res)) return;
  try {
    const data = await archangeService.setPartnerType(req.params.id, req.body.type, { months: req.body.months });
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Erreur lors du changement de type de partenaire');
  }
});

// @route   POST /api/partnership/admin/run
// @desc    Lancer à la main les rappels Archanges (sinon tâche quotidienne à 8h30)
router.post('/admin/run', authenticateToken, authorizeRoles('admin'), async (req, res) => {
  try {
    res.json({ success: true, data: await archangeService.processDue() });
  } catch (error) {
    handleError(res, error, 'Erreur lors du traitement des rappels Archanges');
  }
});

module.exports = router;
