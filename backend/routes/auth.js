const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { body, param, validationResult } = require('express-validator');

const User = require('../models/User');
const Session = require('../models/Session');
const { protect } = require('../middleware/auth');
const { requireMfaSession } = require('../middleware/mfaSession');
const {
  generateOTP,
  sendOTPEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
  sendSecurityAlertEmail,
} = require('../utils/mailer');
const { recordAudit, getClientMeta } = require('../utils/audit');
const {
  cookieBase,
  isAllowedFrontendOrigin,
  isProduction,
  primaryOrigin,
  publicFrontendOrigin,
  hashToken,
} = require('../config/security');
const { deviceNameFromUserAgent } = require('../utils/device');

const router = express.Router();
const MFA_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const OTP_TTL_MS = (Number.parseInt(process.env.OTP_EXPIRY_MINUTES, 10) || 5) * 60 * 1000;
const OTP_MAX_ATTEMPTS = 3;
const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
const educationEmailRule = (field = 'email') =>
  body(field)
    .trim()
    .isEmail()
    .withMessage('Email is not valid.')
    .bail()
    .normalizeEmail()
    .matches(/^[^@\s]+@iilm\.edu$/i)
    .withMessage('Use your @iilm.edu education email address.');

const validate = (rules) => [
  ...rules,
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty())
      return res.status(400).json({
        success: false,
        message: 'Please correct the highlighted fields.',
        errors: errors.array().map((error) => ({ field: error.path, message: error.msg })),
      });
    next();
  },
];

const passwordRule = body('password')
  .isString()
  .isLength({ min: 12, max: 128 })
  .matches(/[a-z]/)
  .matches(/[A-Z]/)
  .matches(/[0-9]/)
  .matches(/[^A-Za-z0-9]/)
  .withMessage('Password does not meet the security policy.');

const safeUser = (user) => ({
  id: user._id,
  studentId: user.studentId,
  fullName: user.fullName,
  email: user.email,
  department: user.department,
  semester: user.semester,
  role: user.role,
  profileImage: user.profileImage,
  lastLogin: user.lastLogin,
  isVerified: user.isVerified,
  biometricEnabled: user.biometricEnabled,
});

const signSessionToken = (userId, sessionId, type, expiresIn) =>
  jwt.sign({ id: userId.toString(), sid: sessionId.toString(), type }, process.env.JWT_SECRET, { expiresIn });

const createSession = async (req, user, type, stage, ttlMs) => {
  const { ipHash, userAgent } = getClientMeta(req);
  const session = new Session({
    user: user._id,
    tokenHash: 'pending',
    type,
    stage,
    expiresAt: new Date(Date.now() + ttlMs),
    ipHash,
    userAgent,
    deviceName: deviceNameFromUserAgent(userAgent),
  });
  const token = signSessionToken(user._id, session._id, type, `${Math.floor(ttlMs / 1000)}s`);
  session.tokenHash = hashToken(token);
  await session.save();
  return { session, token };
};

const clearMfaCookie = (res) => res.clearCookie('mfa_token', cookieBase);
const clearAccessCookie = (res) => res.clearCookie('access_token', cookieBase);

const revokeMfaSession = async (res, session) => {
  if (session) await Session.updateOne({ _id: session._id }, { $set: { revokedAt: new Date() } });
  clearMfaCookie(res);
};

const createAccessResponse = async (req, res, user, mfaSession = null) => {
  const { session, token } = await createSession(req, user, 'access', 'complete', ACCESS_TTL_MS);
  const { ipHash, userAgent } = getClientMeta(req);
  const suspicious = Boolean(user.lastLoginIpHash && user.lastLoginIpHash !== ipHash);
  user.lastLogin = new Date();
  user.lastLoginIpHash = ipHash;
  user.lastLoginUserAgent = userAgent;
  user.mfaStep = 'complete';
  user.biometricRetryAt = null;
  await user.save();
  if (mfaSession) await revokeMfaSession(res, mfaSession);
  res.cookie('access_token', token, { ...cookieBase, maxAge: ACCESS_TTL_MS });
  await recordAudit(req, {
    user: user._id,
    event: 'LOGIN_SUCCESS',
    outcome: 'success',
    details: { suspicious },
  });
  if (suspicious) {
    await recordAudit(req, { user: user._id, event: 'SUSPICIOUS_NEW_DEVICE', outcome: 'info' });
    sendSecurityAlertEmail(user.email, user.fullName, {
      title: 'New device signed in',
      message: `A new ${session.deviceName} signed in to your account.`,
    }).catch(() => {});
  }
  return res.json({
    success: true,
    message: 'Authentication complete.',
    user: safeUser(user),
    sessionId: session._id,
    suspicious,
  });
};

const sendAndStoreOtp = async (req, user) => {
  const otp = generateOTP();
  user.otpHash = await bcrypt.hash(otp, 12);
  user.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
  user.otpAttempts = 0;
  user.mfaStep = 'otp_pending';
  await user.save();
  try {
    await sendOTPEmail(user.email, otp, user.fullName);
    await recordAudit(req, { user: user._id, event: 'OTP_GENERATED', outcome: 'success' });
  } catch (error) {
    user.otpHash = null;
    user.otpExpiry = null;
    await user.save();
    await recordAudit(req, {
      user: user._id,
      event: 'OTP_DELIVERY_FAILED',
      outcome: 'failure',
      details: { reason: error.message === 'EMAIL_NOT_CONFIGURED' ? 'not_configured' : 'delivery_error' },
    });
    throw error;
  }
  return otp;
};

router.post('/register', (_req, res) =>
  res.status(403).json({
    success: false,
    message: 'Student accounts can only be created by an administrator.',
  }),
);

router.post('/email-verify/send', protect, async (req, res) => {
  try {
    if (req.user.isVerified)
      return res.status(400).json({ success: false, message: 'Email is already verified.' });
    const token = jwt.sign({ id: req.user._id.toString(), type: 'email_verify' }, process.env.JWT_SECRET, {
      expiresIn: '24h',
    });
    const requestOrigin = isAllowedFrontendOrigin(req.get('origin'))
      ? req.get('origin')
      : publicFrontendOrigin || primaryOrigin;
    const verifyUrl = new URL('/', requestOrigin);
    verifyUrl.searchParams.set('verifyToken', token);
    await sendVerificationEmail(req.user.email, verifyUrl.toString(), req.user.fullName);
    return res.json({ success: true, message: 'Verification email sent.' });
  } catch {
    return res.status(503).json({ success: false, message: 'Could not send verification email.' });
  }
});

router.post(
  '/email-verify/confirm',
  validate([body('token').isString().isLength({ min: 32, max: 512 })]),
  async (req, res) => {
    let payload;
    try {
      payload = jwt.verify(req.body.token, process.env.JWT_SECRET);
    } catch {
      return res.status(400).json({ success: false, message: 'Verification link is invalid or expired.' });
    }
    if (payload.type !== 'email_verify')
      return res.status(400).json({ success: false, message: 'Invalid verification link.' });
    const user = await User.findById(payload.id);
    if (!user) return res.status(400).json({ success: false, message: 'User not found.' });
    user.isVerified = true;
    await user.save();
    await recordAudit(req, { user: user._id, event: 'EMAIL_VERIFIED', outcome: 'success' });
    return res.json({ success: true, message: 'Email verified successfully.' });
  },
);

router.post(
  '/login',
  validate([
    body('studentId').trim().isLength({ min: 4, max: 32 }),
    body('password').isString().isLength({ min: 1, max: 128 }),
  ]),
  async (req, res) => {
    try {
      const studentId = req.body.studentId.trim().toUpperCase();
      const user = await User.findOne({ studentId }).select('+otpHash');
      const invalid = () => res.status(401).json({ success: false, message: 'Invalid credentials.' });
      if (user?.role === 'student' && !user.adminCreated) return invalid();
      if (!user) {
        await recordAudit(req, {
          event: 'LOGIN_FAILURE',
          outcome: 'failure',
          details: { reason: 'invalid_credentials' },
        });
        return invalid();
      }
      if (user.isLocked()) {
        await recordAudit(req, { user: user._id, event: 'LOCKED_ACCOUNT_LOGIN', outcome: 'failure' });
        return res.status(423).json({
          success: false,
          message: 'This account is temporarily locked. Contact support or try later.',
        });
      }
      if (!(await user.comparePassword(req.body.password))) {
        user.loginAttempts += 1;
        if (user.loginAttempts >= 5) {
          user.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
          user.loginAttempts = 0;
          await recordAudit(req, { user: user._id, event: 'ACCOUNT_LOCKED', outcome: 'info' });
        }
        await user.save();
        await recordAudit(req, {
          user: user._id,
          event: 'LOGIN_FAILURE',
          outcome: 'failure',
          details: { reason: 'invalid_credentials' },
        });
        return invalid();
      }

      user.loginAttempts = 0;
      user.lockUntil = null;
      let devOtp = null;
      try {
        await sendAndStoreOtp(req, user);
      } catch {
        if (isProduction) {
          return res.status(503).json({
            success: false,
            message: 'We could not deliver a verification code. Please try again later.',
          });
        }
        // Development fallback: surface the code on screen when email delivery fails.
        devOtp = generateOTP();
        user.otpHash = await bcrypt.hash(devOtp, 12);
        user.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
        user.otpAttempts = 0;
        user.mfaStep = 'otp_pending';
        await user.save();
      }
      const { token } = await createSession(req, user, 'mfa', 'otp_pending', MFA_TTL_MS);
      res.cookie('mfa_token', token, { ...cookieBase, maxAge: MFA_TTL_MS });
      return res.json({
        success: true,
        nextStep: 'otp',
        devOtp,
        message: devOtp
          ? 'Email delivery failed. Use the development code shown on screen.'
          : 'A verification code was sent to your registered email.',
      });
    } catch {
      return res.status(500).json({ success: false, message: 'Unable to start authentication.' });
    }
  },
);

const verifyOtpRequest = async (req, res) => {
  const { user, mfaSession } = req;
  try {
    if (
      mfaSession.stage !== 'otp_pending' ||
      !user.otpHash ||
      !user.otpExpiry ||
      user.otpExpiry <= new Date()
    ) {
      user.otpHash = null;
      user.otpExpiry = null;
      user.otpAttempts = 0;
      user.mfaStep = 'none';
      await user.save();
      await revokeMfaSession(res, mfaSession);
      await recordAudit(req, { user: user._id, event: 'OTP_EXPIRED', outcome: 'failure' });
      return res
        .status(400)
        .json({ success: false, message: 'The verification code has expired. Sign in again.' });
    }
    const validOtp = await bcrypt.compare(req.body.otp.trim(), user.otpHash);
    if (!validOtp) {
      user.otpAttempts += 1;
      const attemptsLeft = OTP_MAX_ATTEMPTS - user.otpAttempts;
      await recordAudit(req, {
        user: user._id,
        event: 'OTP_VERIFICATION_FAILURE',
        outcome: 'failure',
        details: { attemptsLeft: Math.max(0, attemptsLeft) },
      });
      if (user.otpAttempts >= OTP_MAX_ATTEMPTS) {
        user.otpHash = null;
        user.otpExpiry = null;
        user.otpAttempts = 0;
        user.mfaStep = 'none';
        await user.save();
        await revokeMfaSession(res, mfaSession);
        return res.status(429).json({ success: false, message: 'Too many invalid codes. Sign in again.' });
      }
      await user.save();
      return res.status(400).json({
        success: false,
        message: `Invalid verification code. ${attemptsLeft} attempt(s) remaining.`,
      });
    }

    user.otpHash = null;
    user.otpExpiry = null;
    user.otpAttempts = 0;
    await user.save();
    await recordAudit(req, { user: user._id, event: 'OTP_VERIFICATION_SUCCESS', outcome: 'success' });

    // Accounts with biometrics enabled must clear a second factor (face or fingerprint).
    if (user.biometricEnabled) {
      mfaSession.stage = 'biometric_pending';
      await mfaSession.save();
      return res.json({
        success: true,
        nextStep: 'biometric',
        biometricMethod: user.biometricMethod || 'face',
        message: 'Complete biometric verification to finish signing in.',
      });
    }

    return createAccessResponse(req, res, user, mfaSession);
  } catch {
    return res.status(500).json({ success: false, message: 'Unable to verify the code.' });
  }
};

const sendOtpRequest = async (req, res) => {
  try {
    if (req.mfaSession.stage !== 'otp_pending')
      return res
        .status(409)
        .json({ success: false, message: 'This authentication step is no longer active.' });
    await sendAndStoreOtp(req, req.user);
    return res.json({ success: true, message: 'A new verification code was sent.' });
  } catch {
    return res
      .status(503)
      .json({ success: false, message: 'We could not deliver a verification code. Please try again later.' });
  }
};

router.post(
  '/otp/verify',
  requireMfaSession,
  validate([
    body('otp')
      .trim()
      .matches(/^\d{6}$/),
  ]),
  verifyOtpRequest,
);

router.post(
  '/verify-otp',
  requireMfaSession,
  validate([
    body('otp')
      .trim()
      .matches(/^\d{6}$/),
  ]),
  verifyOtpRequest,
);

router.post('/otp/send', requireMfaSession, sendOtpRequest);
router.post('/resend-otp', requireMfaSession, sendOtpRequest);

// ===== BIOMETRIC (camera face + fingerprint gesture, no passkey) =====
const FACE_MATCH_THRESHOLD = 1.1;

// A face signature is a flat array of normalized grayscale samples.
const isValidFaceSignature = (value) =>
  Array.isArray(value) && value.length >= 6 && value.every((sample) => Number.isFinite(sample));

const faceSignatureDistance = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

router.get('/biometric/status', protect, (req, res) =>
  res.json({
    success: true,
    biometricEnabled: Boolean(req.user.biometricEnabled),
    method: req.user.biometricMethod || 'face',
  }),
);

router.post(
  '/biometric/enroll',
  protect,
  validate([
    body('method').isString().isIn(['face', 'fingerprint']).withMessage('Choose face or fingerprint.'),
  ]),
  async (req, res) => {
    try {
      const { method, signature } = req.body;
      if (method === 'face' && !isValidFaceSignature(signature))
        return res
          .status(400)
          .json({ success: false, message: 'Face capture is invalid. Please try again.' });
      const user = await User.findById(req.user._id).select('+biometricSignature');
      user.biometricMethod = method;
      user.biometricSignature = method === 'face' ? signature : undefined;
      user.biometricEnabled = true;
      await user.save();
      await recordAudit(req, {
        user: user._id,
        event: 'BIOMETRIC_ENABLED',
        outcome: 'success',
        details: { method },
      });
      return res.json({
        success: true,
        message:
          method === 'face'
            ? 'Face biometric enabled. You will verify your face after the email code.'
            : 'Fingerprint biometric enabled. You will scan your fingerprint after the email code.',
      });
    } catch {
      return res.status(500).json({ success: false, message: 'Could not enable biometric verification.' });
    }
  },
);

router.post('/biometric/disable', protect, async (req, res) => {
  const user = await User.findById(req.user._id).select('+biometricSignature');
  user.biometricEnabled = false;
  user.biometricSignature = undefined;
  await user.save();
  await recordAudit(req, { user: user._id, event: 'BIOMETRIC_DISABLED', outcome: 'success' });
  return res.json({ success: true, message: 'Biometric verification disabled.' });
});

router.post('/biometric/verify', requireMfaSession, async (req, res) => {
  try {
    const { mfaSession } = req;
    if (mfaSession.stage !== 'biometric_pending')
      return res
        .status(400)
        .json({ success: false, message: 'Biometric step is not active. Sign in again.' });

    const user = await User.findById(req.user._id).select('+biometricSignature');
    const method = req.body.method === 'fingerprint' ? 'fingerprint' : 'face';

    if (user.biometricRetryAt && user.biometricRetryAt > new Date()) {
      const retryAfter = Math.ceil((user.biometricRetryAt.getTime() - Date.now()) / 1000);
      return res.status(429).json({
        success: false,
        message: `Too many failed attempts. Restart authentication in ${retryAfter}s.`,
        retryAfter,
      });
    }

    if (method === 'face') {
      const reference = user.biometricSignature;
      const attempt = req.body.signature;
      if (!isValidFaceSignature(reference) || !isValidFaceSignature(attempt))
        return res
          .status(400)
          .json({ success: false, message: 'Face data missing. Enroll again in Security Settings.' });
      if (faceSignatureDistance(reference, attempt) > FACE_MATCH_THRESHOLD) {
        user.biometricRetryAt = new Date(Date.now() + 60 * 1000);
        await user.save();
        await revokeMfaSession(res, mfaSession);
        await recordAudit(req, {
          user: user._id,
          event: 'BIOMETRIC_VERIFICATION_FAILURE',
          outcome: 'failure',
        });
        return res.status(429).json({
          success: false,
          message: 'Face verification failed. Please try again in 60 seconds.',
          retryAfter: 60,
        });
      }
    }

    await recordAudit(req, {
      user: user._id,
      event: 'BIOMETRIC_VERIFICATION_SUCCESS',
      outcome: 'success',
      details: { method },
    });
    return createAccessResponse(req, res, user, mfaSession);
  } catch {
    return res.status(400).json({ success: false, message: 'Biometric verification failed.' });
  }
});

router.get('/me', protect, async (req, res) => {
  return res.json({ success: true, user: safeUser(req.user) });
});

router.get('/sessions', protect, async (req, res) => {
  const sessions = await Session.find({
    user: req.user._id,
    type: 'access',
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  })
    .select('createdAt lastSeenAt expiresAt userAgent deviceName')
    .sort({ lastSeenAt: -1 })
    .lean();
  return res.json({
    success: true,
    sessions: sessions.map((session) => ({
      id: session._id,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      expiresAt: session.expiresAt,
      device: session.deviceName || session.userAgent || 'Unknown device',
      current: session._id.toString() === req.session._id.toString(),
    })),
  });
});

router.delete('/sessions/:id', protect, validate([param('id').isMongoId()]), async (req, res) => {
  const result = await Session.updateOne(
    { _id: req.params.id, user: req.user._id, type: 'access', revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  if (!result.modifiedCount)
    return res.status(404).json({ success: false, message: 'Active session not found.' });
  await recordAudit(req, {
    user: req.user._id,
    event: 'SESSION_REVOKED',
    outcome: 'success',
    details: { self: req.params.id === req.session._id.toString() },
  });
  if (req.params.id === req.session._id.toString()) clearAccessCookie(res);
  return res.json({ success: true, message: 'Session signed out.' });
});

router.delete('/sessions', protect, async (req, res) => {
  const result = await Session.updateMany(
    {
      user: req.user._id,
      type: 'access',
      _id: { $ne: req.session._id },
      revokedAt: null,
    },
    { $set: { revokedAt: new Date() } },
  );
  await recordAudit(req, {
    user: req.user._id,
    event: 'ALL_OTHER_SESSIONS_REVOKED',
    outcome: 'success',
    details: { count: result.modifiedCount },
  });
  return res.json({ success: true, message: `${result.modifiedCount} other session(s) signed out.` });
});

router.post('/logout', protect, async (req, res) => {
  await Session.updateOne({ _id: req.session._id }, { $set: { revokedAt: new Date() } });
  clearAccessCookie(res);
  await recordAudit(req, { user: req.user._id, event: 'LOGOUT', outcome: 'success' });
  return res.json({ success: true, message: 'Signed out successfully.' });
});

router.post('/password-reset/request', validate([educationEmailRule()]), async (req, res) => {
  const student = await User.findOne({
    email: req.body.email.toLowerCase(),
    role: 'student',
    adminCreated: true,
  });
  const genericMessage =
    'If that student account exists, a password reset link has been sent to its registered email.';
  if (!student) return res.json({ success: true, message: genericMessage });
  const token = jwt.sign({ id: student._id.toString(), type: 'password_reset' }, process.env.JWT_SECRET, {
    expiresIn: `${Math.floor(PASSWORD_RESET_TTL_MS / 1000)}s`,
  });
  const requestOrigin = isAllowedFrontendOrigin(req.get('origin'))
    ? req.get('origin')
    : publicFrontendOrigin || primaryOrigin;
  const resetUrl = new URL('/', requestOrigin);
  resetUrl.searchParams.set('resetToken', token);
  try {
    await sendPasswordResetEmail(student.email, resetUrl.toString(), student.fullName);
    await recordAudit(req, { user: student._id, event: 'PASSWORD_RESET_REQUESTED', outcome: 'success' });
  } catch {
    await recordAudit(req, {
      user: student._id,
      event: 'PASSWORD_RESET_DELIVERY_FAILED',
      outcome: 'failure',
    });
    return res.status(503).json({
      success: false,
      message: 'We could not send the reset link. Check the mail configuration and try again.',
    });
  }
  return res.json({ success: true, message: genericMessage });
});

router.post(
  '/password-reset/confirm',
  validate([body('token').isString().isLength({ min: 32, max: 256 }), passwordRule]),
  async (req, res) => {
    let payload;
    try {
      payload = jwt.verify(req.body.token, process.env.JWT_SECRET);
    } catch {
      return res.status(400).json({ success: false, message: 'The reset link is invalid or expired.' });
    }
    if (payload.type !== 'password_reset')
      return res.status(400).json({ success: false, message: 'The reset link is invalid or expired.' });
    const user = await User.findById(payload.id);
    if (!user || (user.passwordChangedAt && user.passwordChangedAt.getTime() >= payload.iat * 1000)) {
      return res.status(400).json({ success: false, message: 'The reset link is invalid or expired.' });
    }
    user.password = req.body.password;
    user.passwordChangedAt = new Date();
    user.loginAttempts = 0;
    user.lockUntil = null;
    await user.save();
    await Session.updateMany({ user: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    await recordAudit(req, { user: user._id, event: 'PASSWORD_RESET_COMPLETED', outcome: 'success' });
    sendSecurityAlertEmail(user.email, user.fullName, {
      title: 'Password changed',
      message: 'Your password was reset and all active sessions were signed out.',
    }).catch(() => {});
    return res.json({ success: true, message: 'Password updated. Please sign in.' });
  },
);

module.exports = router;
