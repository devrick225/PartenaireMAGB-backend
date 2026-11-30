const express = require('express');
const multer = require('multer');
const { body } = require('express-validator');
const { authenticateToken, authorizeRoles } = require('../middleware/auth');
const {
  listCampaigns,
  getCampaign,
  createCampaign,
  updateCampaign,
  launchCampaign,
  closeCampaign,
  uploadCover,
  getContributions,
} = require('../controllers/campaignController');

const router = express.Router();

// Image de couverture : en mémoire puis envoyée à Cloudinary par le contrôleur
const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return cb(null, true);
    return cb(new Error('Format d\'image non supporté (JPG, PNG ou WebP)'));
  },
});

const campaignFields = (optional) => {
  const field = (name) => (optional ? body(name).optional() : body(name));
  return [
    field('title').trim().isLength({ min: 3, max: 120 }).withMessage('Le titre doit contenir entre 3 et 120 caractères'),
    body('description').optional().isLength({ max: 3000 }).withMessage('La description ne peut pas dépasser 3000 caractères'),
    field('goalAmount').isInt({ min: 1000 }).withMessage('L\'objectif doit être d\'au moins 1 000 FCFA').toInt(),
    body('minDonation').optional().isInt({ min: 200 }).withMessage('Le don minimum doit être d\'au moins 200 FCFA').toInt(),
    body('endsAt').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('Date de fin invalide'),
    body('launch').optional().isBoolean().toBoolean(),
  ];
};

const admin = authorizeRoles('admin');
const staff = authorizeRoles('admin', 'treasurer', 'moderator');

router.get('/', authenticateToken, listCampaigns);
router.post('/', authenticateToken, admin, campaignFields(false), createCampaign);
router.get('/:id', authenticateToken, getCampaign);
router.put('/:id', authenticateToken, admin, campaignFields(true), updateCampaign);
router.post('/:id/launch', authenticateToken, admin, launchCampaign);
router.post('/:id/close', authenticateToken, admin, closeCampaign);
router.post('/:id/cover', authenticateToken, admin, (req, res, next) => {
  coverUpload.single('cover')(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        error: err.code === 'LIMIT_FILE_SIZE' ? 'Image trop lourde (5 Mo maximum)' : err.message,
      });
    }
    return next();
  });
}, uploadCover);
router.get('/:id/contributions', authenticateToken, staff, getContributions);

module.exports = router;
