'use server';

import type { SupabaseClient, User } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getSession } from '@/lib/data';
import { isConfigured, supabaseServer, supabaseService } from '@/lib/supabase/server';

/**
 * Comptes de l’équipe, gérés par la régie : invitation par e-mail (connexion par lien, sans mot de passe),
 * accès régie (toutes les enseignes) ou siège (une enseigne), retrait d’un accès.
 */

export interface InviteResult {
  ok?: string;
  link?: string;
  error?: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function findUserByEmail(admin: SupabaseClient, email: string): Promise<User | null> {
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit;
    if (data.users.length < 200) return null;
  }
  return null;
}

export async function inviteMember(_prev: InviteResult | null, form: FormData): Promise<InviteResult> {
  if (!isConfigured) return { error: 'Supabase n’est pas configuré.' };
  const session = await getSession();
  if (!session.isPlatformAdmin) return { error: 'Réservé à la régie.' };

  const email = String(form.get('email') ?? '').trim().toLowerCase();
  const name = String(form.get('name') ?? '').trim().slice(0, 80);
  const access = String(form.get('access') ?? '');
  const orgId = String(form.get('org_id') ?? '');
  if (!EMAIL.test(email)) return { error: 'Adresse e-mail invalide.' };
  if (access !== 'regie' && access !== 'hq') return { error: 'Choisissez un accès.' };
  const org = session.orgs.find((o) => o.id === orgId);
  if (access === 'hq' && !org) return { error: 'Choisissez l’enseigne.' };

  const admin = supabaseService();
  const h = await headers();
  const redirectTo = `${h.get('x-forwarded-proto') ?? 'https'}://${h.get('host')}/auth/confirm?next=%2Fregie`;

  let user = await findUserByEmail(admin, email);
  const existed = Boolean(user);
  let link: string | undefined;
  if (!user) {
    const { data, error } = await admin.auth.admin.inviteUserByEmail(email, { data: { full_name: name }, redirectTo });
    if (!error && data.user) user = data.user;
    else {
      // E-mail refusé par Supabase (envoi limité sans serveur d’e-mail dédié) : le compte est créé
      // et la régie reçoit le lien de connexion à transmettre elle-même.
      const again = await findUserByEmail(admin, email);
      const { data: gen, error: genError } = await admin.auth.admin.generateLink(
        again ? { type: 'magiclink', email, options: { redirectTo } } : { type: 'invite', email, options: { data: { full_name: name }, redirectTo } }
      );
      if (genError || !gen.user) return { error: `Invitation impossible : ${genError?.message ?? error?.message ?? 'erreur inconnue'}.` };
      user = gen.user;
      link = gen.properties.action_link;
    }
  }

  const profile: { id: string; full_name?: string; is_platform_admin?: boolean } = { id: user.id };
  if (name) profile.full_name = name;
  if (access === 'regie') profile.is_platform_admin = true;
  const { error: profileError } = await admin.from('profiles').upsert(profile, { onConflict: 'id' });
  if (profileError) return { error: `Compte créé, mais accès non enregistré : ${profileError.message}.` };
  if (access === 'hq') {
    const { error: e } = await admin
      .from('memberships')
      .upsert({ user_id: user.id, org_id: orgId, role: 'hq', region_id: null, store_id: null }, { onConflict: 'user_id,org_id' });
    if (e) return { error: `Compte créé, mais accès non enregistré : ${e.message}.` };
  }

  revalidatePath('/regie/equipe');
  const what = access === 'regie' ? 'accès régie (toutes les enseignes)' : `accès siège ${org!.name}`;
  if (link) return { ok: `Compte prêt, ${what}. Supabase n’a pas pu envoyer l’e-mail : transmettez ce lien à ${email}. Il ne sert qu’une fois et expire vite ; ensuite, la connexion se fait sur la page d’accueil avec son adresse.`, link };
  if (existed) return { ok: `${email} avait déjà un compte : ${what} ajouté. Il se connecte avec son adresse sur la page de connexion.` };
  return { ok: `Invitation envoyée à ${email}, ${what}. Il clique sur le lien reçu pour entrer.` };
}

export async function removeAccess(form: FormData) {
  const session = await getSession();
  if (!isConfigured || !session.isPlatformAdmin) throw new Error('Réservé à la régie.');
  const userId = String(form.get('user_id') ?? '');
  const kind = String(form.get('kind') ?? '');
  const sb = await supabaseServer();
  const {
    data: { user: me }
  } = await sb.auth.getUser();
  const admin = supabaseService();
  if (kind === 'regie') {
    if (me?.id === userId) throw new Error('Vous ne pouvez pas retirer votre propre accès régie.');
    const { error } = await admin.from('profiles').update({ is_platform_admin: false }).eq('id', userId);
    if (error) throw error;
  } else {
    const { error } = await admin.from('memberships').delete().eq('user_id', userId).eq('org_id', String(form.get('org_id') ?? ''));
    if (error) throw error;
  }
  revalidatePath('/regie/equipe');
  redirect('/regie/equipe?retire=1');
}
