import { ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import type { Tx } from './db.js';
import type { Actor } from './auth.js';
export async function draftAdmin(c:Tx,actor:Actor) {
  const id=z.string().uuid().parse(actor.id),user=(await c.query('SELECT active,role FROM users WHERE id=$1 FOR SHARE',[id])).rows[0];
  if(!user?.active||user.role!=='admin')throw new ForbiddenException('Aktif yönetici yetkisi gerekli.');
}
