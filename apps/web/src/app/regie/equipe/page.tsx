import type { User } from '@supabase/supabase-js';
import { getSession } from '@/lib/data';
import { isConfigured, supabaseServer, supabaseService } from '@/lib/supabase/server';
import { removeAccess } from '../equipe-actions';
import { InviteForm } from './InviteForm';

export const metadata = { title: 'Équipe' };

const ROLE: Record<string, string> = { hq: 'Siège', regional: 'Régional', store_manager: 'Boutique' };
const day = (iso: string) => new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/Paris' });

export default async function Equipe({ searchParams }: { searchParams: Promise<{ retire?: string }> }) {
  const { retire } = await searchParams;
  const { org, orgs, isPlatformAdmin } = await getSession();
  if (!org) return null;
  if (!isConfigured || !isPlatformAdmin) return <div className="card empty">Réservé à la régie.</div>;

  const admin = supabaseService();
  const sb = await supabaseServer();
  const users: User[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    users.push(...data.users);
    if (data.users.length < 200) break;
  }
  const [{ data: profiles }, { data: members }, { data: me }] = await Promise.all([
    admin.from('profiles').select('id, full_name, is_platform_admin'),
    admin.from('memberships').select('user_id, org_id, role'),
    sb.auth.getUser()
  ]);
  const profileOf = new Map((profiles ?? []).map((p) => [p.id as string, p]));
  const orgName = new Map(orgs.map((o) => [o.id, o.name]));
  const rows = users
    .map((u) => {
      const p = profileOf.get(u.id);
      const access = (members ?? []).filter((m) => m.user_id === u.id);
      return { u, name: (p?.full_name as string) || '', regie: Boolean(p?.is_platform_admin), access };
    })
    .sort((a, b) => Number(b.regie) - Number(a.regie) || (a.u.email ?? '').localeCompare(b.u.email ?? ''));

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Toutes les enseignes</div>
          <h1>Équipe</h1>
          <p className="lead">Chaque personne a son propre compte. La connexion se fait par un lien reçu par e-mail : pas de mot de passe à créer ni à partager.</p>
        </div>
        {retire && <span className="tag" role="status">Accès retiré</span>}
      </div>

      <section className="card">
        <h2>Inviter quelqu’un</h2>
        <div style={{ marginTop: 14 }}>
          <InviteForm orgs={orgs.map((o) => ({ id: o.id, name: o.name }))} orgId={org.id} />
        </div>
      </section>

      <section className="card">
        <h2>Comptes</h2>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Personne</th><th>Accès</th><th>Dernière connexion</th></tr></thead>
            <tbody>
              {rows.map(({ u, name, regie, access }) => (
                <tr key={u.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{name || u.email}</div>
                    {name && <div className="small muted">{u.email}</div>}
                  </td>
                  <td>
                    <div className="actions" style={{ alignItems: 'center' }}>
                      {regie && (
                        <form action={removeAccess} className="actions" style={{ alignItems: 'center', gap: 6 }}>
                          <span className="tag">Régie</span>
                          <input type="hidden" name="user_id" value={u.id} />
                          <input type="hidden" name="kind" value="regie" />
                          {me.user?.id !== u.id && <button className="btn btn-secondary btn-small" type="submit" aria-label={`Retirer l’accès régie de ${u.email}`}>Retirer</button>}
                        </form>
                      )}
                      {access.map((m) => (
                        <form key={m.org_id} action={removeAccess} className="actions" style={{ alignItems: 'center', gap: 6 }}>
                          <span className="tag">{ROLE[m.role as string] ?? m.role} · {orgName.get(m.org_id as string) ?? 'enseigne'}</span>
                          <input type="hidden" name="user_id" value={u.id} />
                          <input type="hidden" name="kind" value="org" />
                          <input type="hidden" name="org_id" value={m.org_id} />
                          <button className="btn btn-secondary btn-small" type="submit" aria-label={`Retirer l’accès de ${u.email} à ${orgName.get(m.org_id as string) ?? 'l’enseigne'}`}>Retirer</button>
                        </form>
                      ))}
                      {!regie && !access.length && <span className="small muted">Aucun accès</span>}
                    </div>
                  </td>
                  <td className="small muted">
                    {u.last_sign_in_at ? day(u.last_sign_in_at) : u.invited_at ? `Invité le ${day(u.invited_at)}, pas encore connecté` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
