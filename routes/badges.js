const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const badgeService = require('../services/badgeService');

const router = express.Router();

// @route   GET /api/badges/me
// @desc    Badges du donateur : gagnés (avec date) et à débloquer (avec progression)
// @access  Private
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const data = await badgeService.listBadges(req.user.id);
    if (!data) return res.status(404).json({ success: false, error: 'Utilisateur introuvable' });
    res.json({ success: true, data });
  } catch (error) {
    console.error('Erreur badges:', error);
    res.status(500).json({ success: false, error: 'Impossible de charger vos badges' });
  }
});

module.exports = router;
