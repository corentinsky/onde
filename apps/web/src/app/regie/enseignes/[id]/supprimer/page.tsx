import Link from 'next/link';
import { getSession } from '@/lib/data';
import { isConfigured, supabaseServer, supabaseService } from '@/lib/supabase/server';
import { deleteOrg } from '../../../enseignes-actions';

export const metadata = { title: 'Supprimer une enseigne' };

export default async function SupprimerEnseigne({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ erreur?: string }> }) {
  const [{ id }, { erreur }] = await Promise.all([params, searchParams]);
  const { orgs, isPlatformAdmin } = await getSession();
  if (!isPlatformAdmin) return <div className="card empty">Réservé à la régie.</div>;
  const org = orgs.find((o) => o.id === id);
  if (!org) return <div className="card empty">Enseigne introuvable. <Link href="/regie/enseignes">Retour aux enseignes</Link></div>;

  const counts = { stores: 0, devices: 0, online: 0, playlists: 0, spots: 0, logs: 0, members: 0 };
  let lastLogin: string | null = null;
  if (isConfigured && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const admin = supabaseService();
    const n = async (table: string) => (await admin.from(table).select('*', { count: 'exact', head: true }).eq('org_id', id)).count ?? 0;
    const [stores, playlists, spots, logs, members, { data: devices }, { data: u }] = await Promise.all([
      n('stores'),
      n('playlists'),
      n('spots'),
      n('play_logs'),
      n('memberships'),
      admin.from('devices').select('last_seen_at, stores!inner(org_id)').eq('stores.org_id', id),
      (await supabaseServer()).auth.getUser()
    ]);
    const now = Date.now();
    Object.assign(counts, {
      stores,
      playlists,
      spots,
      logs,
      members,
      devices: devices?.length ?? 0,
      online: (devices ?? []).filter((d) => d.last_seen_at && now - Date.parse(d.last_seen_at as string) < 5 * 60_000).length
    });
    lastLogin = u.user?.last_sign_in_at ?? null;
  }
  const stale = !lastLogin || Date.now() - Date.parse(lastLogin) > 12 * 3_600_000;
  const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow"><Link href="/regie/enseignes">← Enseignes</Link></div>
          <h1>Supprimer « {org.name} »</h1>
          <p className="lead">La suppression est définitive : rien ne pourra être récupéré.</p>
        </div>
      </div>

      <section className="card" style={{ borderTop: '4px solid var(--danger)' }}>
        <h2>Ce qui sera effacé</h2>
        <ul style={{ margin: '10px 0', paddingLeft: 20, lineHeight: 1.8 }}>
          <li>{plural(counts.stores, 'boutique', 'boutiques')} et {plural(counts.devices, 'lecteur appairé', 'lecteurs appairés')}{counts.online > 0 && <strong style={{ color: 'var(--danger)' }}> (dont {counts.online} en train de diffuser, qui s’arrêtera)</strong>}</li>
          <li>Ses ambiances, sa journée type et {plural(counts.playlists, 'liste de lecture', 'listes de lecture')}</li>
          <li>{plural(counts.spots, 'spot', 'spots')} avec leurs sons, et {plural(counts.logs, 'preuve de diffusion', 'preuves de diffusion')}</li>
          <li>Son flux sur l’émetteur, son logo et ses règles de diffusion</li>
          <li>{plural(counts.members, 'accès', 'accès')} du siège et des boutiques à cette enseigne (les comptes eux-mêmes restent)</li>
        </ul>
        <p className="sub" style={{ marginBottom: 0 }}>Ce qui reste : les titres de la bibliothèque, communs à toutes les enseignes, et les autres enseignes.</p>
      </section>

      <section className="card">
        <h2>Confirmer</h2>
        {stale && (
          <p className="small" role="alert" style={{ color: 'var(--danger)' }}>
            Par sécurité, une suppression demande une connexion de moins de 12 heures. <Link href="/login?mode=lien">Reconnectez-vous</Link>, puis revenez ici.
          </p>
        )}
        <form action={deleteOrg} style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 10 }}>
          <input type="hidden" name="org_id" value={org.id} />
          <label className="field" style={{ maxWidth: 420 }}>
            <span>Tapez le nom de l’enseigne : <strong>{org.name}</strong></span>
            <input className="input" name="confirm_name" required autoComplete="off" spellCheck={false} />
          </label>
          <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <input type="checkbox" name="understood" value="oui" required style={{ marginTop: 3 }} />
            <span>Je comprends que l’enseigne et tout ce qu’elle contient seront effacés définitivement.</span>
          </label>
          {erreur && <p className="small" role="alert" style={{ color: 'var(--danger)', margin: 0 }}>{erreur}</p>}
          <div className="actions">
            <button className="btn btn-danger" type="submit">Supprimer définitivement</button>
            <Link className="btn btn-secondary" href="/regie/enseignes">Annuler</Link>
          </div>
        </form>
      </section>
    </>
  );
}
