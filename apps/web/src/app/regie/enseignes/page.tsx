import Link from 'next/link';
import { getSession } from '@/lib/data';
import { isConfigured, supabaseServer } from '@/lib/supabase/server';
import { createOrg, renameOrg } from '../enseignes-actions';

export const metadata = { title: 'Enseignes' };

export default async function Enseignes({ searchParams }: { searchParams: Promise<{ cree?: string; renomme?: string; erreur?: string; supprime?: string }> }) {
  const { cree, renomme, erreur, supprime } = await searchParams;
  const { orgs, org, isPlatformAdmin } = await getSession();
  if (!isPlatformAdmin) return <div className="card empty">Réservé à la régie.</div>;

  const stores = new Map<string, number>();
  const mounts = new Map<string, string>();
  if (isConfigured) {
    const sb = await supabaseServer();
    const [{ data: s }, { data: f }] = await Promise.all([sb.from('stores').select('org_id'), sb.from('streams').select('org_id, mount')]);
    for (const r of s ?? []) stores.set(r.org_id as string, (stores.get(r.org_id as string) ?? 0) + 1);
    for (const r of f ?? []) mounts.set(r.org_id as string, r.mount as string);
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Toutes les enseignes</div>
          <h1>Enseignes</h1>
          <p className="lead">Chaque enseigne a sa radio, sa musique, ses boutiques et ses spots. Elles ne voient jamais les données des autres.</p>
        </div>
        {renomme && <span className="tag" role="status">Nom enregistré</span>}
        {supprime && <span className="tag" role="status">« {supprime} » supprimée</span>}
      </div>

      {cree && (
        <section className="card" role="status">
          <h2>« {cree} » est créée et sélectionnée</h2>
          <p className="sub">Le menu de gauche travaille maintenant sur cette enseigne. Pour la mettre à l’antenne :</p>
          <ol style={{ margin: '10px 0', paddingLeft: 20, lineHeight: 1.8 }}>
            <li><Link href="/regie">Vue d’ensemble</Link> : ajoutez son logo, affiché dans la régie et sur les lecteurs.</li>
            <li><Link href="/regie/bibliotheque">Bibliothèque</Link> : importez ses titres, puis rangez-les dans ses listes depuis <Link href="/regie/ambiances">Ambiances et listes</Link>.</li>
            <li><Link href="/regie/boutiques">Boutiques</Link> : créez ses magasins ; chaque boutique reçoit un code pour son lecteur.</li>
            <li><Link href="/regie/equipe">Équipe</Link> : invitez le siège de l’enseigne s’il doit gérer ses spots.</li>
          </ol>
          <p className="small muted" style={{ marginBottom: 0 }}>Son flux démarre sur l’émetteur dès qu’une liste active contient des titres.</p>
        </section>
      )}

      <section className="card" id="nouvelle">
        <h2>Nouvelle enseigne</h2>
        <form action={createOrg} style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 14 }}>
          <div className="form-grid">
            <label className="field">
              <span>Nom de l’enseigne</span>
              <input className="input" name="name" required minLength={2} maxLength={80} autoComplete="off" placeholder="Ex. : Cache Cache" />
            </label>
            <label className="field">
              <span>Point de départ</span>
              <select className="select" name="starter" defaultValue="oui">
                <option value="oui">Une ambiance « Principale » et sa liste</option>
                <option value="non">Rien, je construis tout</option>
              </select>
            </label>
          </div>
          {erreur && <p className="small" style={{ color: 'var(--danger)', margin: 0 }} role="alert">{erreur}</p>}
          <div className="actions">
            <button className="btn btn-primary" type="submit">Créer l’enseigne</button>
          </div>
        </form>
      </section>

      <section className="card">
        <h2>{orgs.length} enseigne{orgs.length > 1 ? 's' : ''}</h2>
        {orgs.length === 0 ? (
          <p className="sub">Aucune enseigne pour l’instant.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Enseigne</th><th>Boutiques</th><th>Flux</th><th>Gérer</th></tr></thead>
              <tbody>
                {orgs.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        {o.logo && <img src={o.logo} alt="" style={{ height: 22, maxWidth: 70, objectFit: 'contain' }} />}
                        <span style={{ fontWeight: 600 }}>{o.name}</span>
                        {o.id === org?.id && <span className="tag">Sélectionnée</span>}
                      </div>
                    </td>
                    <td>{stores.get(o.id) ?? 0}</td>
                    <td className="small muted">{mounts.has(o.id) ? `/${mounts.get(o.id)}` : 'À la première musique'}</td>
                    <td>
                      <form action={renameOrg} className="actions" style={{ alignItems: 'center', gap: 6, flexWrap: 'nowrap' }}>
                        <input type="hidden" name="org_id" value={o.id} />
                        <input className="input" name="name" defaultValue={o.name} required minLength={2} maxLength={80} aria-label={`Nouveau nom pour ${o.name}`} style={{ minWidth: 140 }} />
                        <button className="btn btn-secondary btn-small" type="submit">Renommer</button>
                        <Link className="btn btn-secondary btn-small" href={`/regie/enseignes/${o.id}/supprimer`} style={{ color: 'var(--danger)' }} aria-label={`Supprimer ${o.name}`}>
                          Supprimer…
                        </Link>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="small muted" style={{ marginBottom: 0 }}>Renommer ne change pas l’adresse du flux, déjà connue des lecteurs.</p>
      </section>
    </>
  );
}
