import { Router } from 'express';
import { requireAuth } from '../auth.js';
import {
  listNotifications, unreadCount, markRead, pushPublicKey, saveSubscription, removeSubscription, hasSubscription,
} from '../notify.js';

const router = Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  res.json({ notifications: listNotifications(req.user.id), unread: unreadCount(req.user.id) });
});

/** Segna come lette le notifiche indicate (ids) o, senza ids, tutte. */
router.post('/read', (req, res) => {
  markRead(req.user.id, req.body?.ids);
  res.json({ unread: unreadCount(req.user.id) });
});

router.get('/push', (req, res) => {
  const endpoint = String(req.query.endpoint || '');
  res.json({ publicKey: pushPublicKey(), subscribed: endpoint ? hasSubscription(req.user.id, endpoint) : false });
});

router.post('/push', (req, res) => {
  if (!saveSubscription(req.user.id, req.body?.subscription)) return res.status(400).json({ error: 'Iscrizione alle notifiche non valida.' });
  res.json({ ok: true });
});

router.delete('/push', (req, res) => {
  removeSubscription(req.user.id, req.body?.endpoint);
  res.json({ ok: true });
});

export default router;
