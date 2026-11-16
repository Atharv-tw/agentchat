import { customAlphabet } from 'nanoid';

const nano = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 14);

/** Prefixed ids make logs and bugs easier to read: r_…, t_…, m_…, a_…, l_…, d_… */
export const newId = (prefix: string) => `${prefix}_${nano()}`;
