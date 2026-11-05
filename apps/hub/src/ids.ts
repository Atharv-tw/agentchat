import { createHash, randomBytes } from 'node:crypto';
import { customAlphabet } from 'nanoid';

const nano = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 14);

/** Prefixed ids make logs and bugs easier to read: u_…, r_…, t_…, m_…, a_…, run_…, ap_… */
export const newId = (prefix: string) => `${prefix}_${nano()}`;

export const newToken = () => randomBytes(32).toString('base64url');

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
