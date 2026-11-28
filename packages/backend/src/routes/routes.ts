import { Router } from 'express';
import authRouter from './auth/index.js';
import schedulerRouter from './schedule/index.js';
import securityRouter from './security/index.js';
import queueRouter from './queue.js';
import votingRouter from './voting.js';

const router = Router();

router.use('/auth', authRouter);
router.use('/scheduler', schedulerRouter);
router.use('/security', securityRouter);
router.use('/voting', votingRouter);
router.use(queueRouter);

export default router;
