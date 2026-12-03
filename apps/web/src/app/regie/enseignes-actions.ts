'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getSession, ORG_COOKIE } from '@/lib/data';
import { slug } from '@/lib/stream';
import { isConfigured, supabaseServer } from '@/lib/supabase/server';

/** Enseignes : création et renommage par la régie. Les règles de diffusion par défaut sont créées par la base. */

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
