'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getSession, ORG_COOKIE } from '@/lib/data';
import { slug } from '@/lib/stream';
import { isConfigured, supabaseServer, supabaseService } from '@/lib/supabase/server';

/** Enseignes : création, renommage et suppression par la régie. Les règles de diffusion par défaut sont créées par la base. */

const fail = (message: string): never => redirect(`/regie/enseignes?erreur=${encodeURIComponent(message)}#nouvelle`);

export async function createOrg(form: FormData) {
  if (!isConfigured) fail('Supabase n’est pas configuré : création impossible en démonstration.');
  const { isPlatformAdmin, orgs } = await getSession();
  if (!isPlatformAdmin) fail('Réservé à la régie.');
  const name = String(form.get('name') ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) fail('Le nom doit faire entre 2 et 80 caractères.');
  if (orgs.some((o) => o.name.toLowerCase() === name.toLowerCase())) fail(`L’enseigne « ${name} » existe déjà.`);

  const sb = await supabaseServer();
  const base = slug(name) || 'enseigne';
  const { data: taken } = await sb.from('organizations').select('slug').like('slug', `${base}%`);
  const used = new Set((taken ?? []).map((t) => t.slug as string));
  let s = base;
  for (let i = 2; used.has(s); i++) s = `${base}-${i}`;

  const { data: org, error } = await sb.from('organizations').insert({ name, slug: s }).select('id').single();
  if (error || !org) fail(`Création impossible : ${error?.message ?? 'erreur inconnue'}.`);
  const id = org!.id as string;

  // Point de départ : une ambiance et sa liste principale, prêtes à recevoir des titres.
  if (form.get('starter') === 'oui') {
    const { data: amb, error: e1 } = await sb.from('ambiences').insert({ org_id: id, name: 'Principale' }).select('id').single();
    if (!e1 && amb) await sb.from('playlists').insert({ org_id: id, ambience_id: amb.id, name: 'Rotation principale' });
  }

  (await cookies()).set(ORG_COOKIE, id, { path: '/', sameSite: 'lax', httpOnly: true, maxAge: 60 * 60 * 24 * 365 });
  revalidatePath('/regie', 'layout');
  redirect(`/regie/enseignes?cree=${encodeURIComponent(name)}`);
}

export async function renameOrg(form: FormData) {
  if (!isConfigured) fail('Supabase n’est pas configuré.');
  const { isPlatformAdmin, orgs } = await getSession();
  if (!isPlatformAdmin) fail('Réservé à la régie.');
  const id = String(form.get('org_id') ?? '');
  const name = String(form.get('name') ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) fail('Le nom doit faire entre 2 et 80 caractères.');
  if (orgs.some((o) => o.id !== id && o.name.toLowerCase() === name.toLowerCase())) fail(`L’enseigne « ${name} » existe déjà.`);
  const sb = await supabaseServer();
  const { error } = await sb.from('organizations').update({ name }).eq('id', id);
  if (error) fail(`Renommage impossible : ${error.message}.`);
  revalidatePath('/regie', 'layout');
  redirect('/regie/enseignes?renomme=1');
}

/** Dernière connexion exigée pour supprimer une enseigne : une session oubliée ouverte ne suffit pas. */
const RECENT_LOGIN_H = 12;

/**
 * Suppression définitive d’une enseigne, avec tout ce qui lui appartient (boutiques, lecteurs, ambiances,
 * listes, spots et leurs sons, journée type, preuves de diffusion, accès). La bibliothèque musicale est
 * commune à toutes les enseignes : les titres restent. Garde-fous : régie uniquement, connexion récente,
 * nom de l’enseigne retapé à l’identique, case cochée ; la suppression est inscrite au journal.
 */
export async function deleteOrg(form: FormData) {
  const id = String(form.get('org_id') ?? '');
  const back = (message: string): never => redirect(`/regie/enseignes/${encodeURIComponent(id)}/supprimer?erreur=${encodeURIComponent(message)}`);
  if (!isConfigured || !process.env.SUPABASE_SERVICE_ROLE_KEY) back('Suppression impossible en démonstration.');
  const sb = await supabaseServer();
  const {
    data: { user }
  } = await sb.auth.getUser();
  if (!user) back('Session expirée : reconnectez-vous.');
  const admin = supabaseService();
  const { data: me } = await admin.from('profiles').select('is_platform_admin').eq('id', user!.id).maybeSingle();
  if (!me?.is_platform_admin) back('Réservé à la régie.');
  const lastLogin = user!.last_sign_in_at ? Date.parse(user!.last_sign_in_at) : 0;
  if (Date.now() - lastLogin > RECENT_LOGIN_H * 3_600_000)
    back(`Par sécurité, reconnectez-vous avant de supprimer une enseigne (dernière connexion il y a plus de ${RECENT_LOGIN_H} h).`);

  const { data: org } = await admin.from('organizations').select('id, name, slug').eq('id', id).maybeSingle();
  if (!org) back('Enseigne introuvable.');
  if (String(form.get('confirm_name') ?? '').trim() !== org!.name) back('Le nom tapé ne correspond pas exactement à celui de l’enseigne.');
  if (form.get('understood') !== 'oui') back('Cochez la case pour confirmer que la suppression est définitive.');

  // Ce qui part, pour le journal.
  const count = async (table: string) => (await admin.from(table).select('*', { count: 'exact', head: true }).eq('org_id', id)).count ?? 0;
  const [stores, spots, playlists, logs] = await Promise.all([count('stores'), count('spots'), count('playlists'), count('play_logs')]);

  // Tables journalisées à la suppression (spots, listes, flux) : on les vide d’abord, tant que l’enseigne
  // existe encore, sinon leur ligne de journal pointerait vers une enseigne en cours d’effacement.
  for (const table of ['spots', 'playlists', 'streams']) {
    const { error: e } = await admin.from(table).delete().eq('org_id', id);
    if (e) back(`Suppression impossible (${table}) : ${e.message}.`);
  }
  const { error } = await admin.from('organizations').delete().eq('id', id);
  if (error) back(`Suppression impossible : ${error.message}.`);
  // Sons des spots (stockage « spots », dossier de l’enseigne) : la base ne les efface pas d’elle-même ;
  // on les retire une fois l’enseigne bien supprimée.
  for (let round = 0; round < 50; round++) {
    const { data: files } = await admin.storage.from('spots').list(id, { limit: 1000 });
    if (!files?.length) break;
    await admin.storage.from('spots').remove(files.map((f) => `${id}/${f.name}`));
    if (files.length < 1000) break;
  }

  // Journal hors enseigne (org_id vide), sinon il partirait avec elle.
  await admin.from('audit_log').insert({
    org_id: null,
    actor_id: user!.id,
    action: 'delete',
    target_type: 'organizations',
    target_id: id,
    data: { name: org!.name, slug: org!.slug, by: user!.email, stores, spots, playlists, play_logs: logs }
  });

  const jar = await cookies();
  if (jar.get(ORG_COOKIE)?.value === id) jar.delete(ORG_COOKIE);
  revalidatePath('/regie', 'layout');
  redirect(`/regie/enseignes?supprime=${encodeURIComponent(org!.name)}`);
}
