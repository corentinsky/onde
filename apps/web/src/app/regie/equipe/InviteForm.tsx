'use client';

import { useActionState, useState } from 'react';
import { inviteMember } from '../equipe-actions';

/** Invitation d’un membre de l’équipe : il reçoit un lien de connexion, sans mot de passe. */
export function InviteForm({ orgs, orgId }: { orgs: { id: string; name: string }[]; orgId: string }) {
  const [state, action, pending] = useActionState(inviteMember, null);
  const [access, setAccess] = useState<'hq' | 'regie'>('hq');
  const [copied, setCopied] = useState(false);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <form action={action} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="form-grid">
          <label className="field">
            <span>Adresse e-mail</span>
            <input className="input" type="email" name="email" required autoComplete="off" placeholder="prenom@entreprise.fr" />
          </label>
          <label className="field">
            <span>Nom (facultatif)</span>
            <input className="input" name="name" autoComplete="off" placeholder="Prénom Nom" />
          </label>
          <label className="field">
            <span>Accès</span>
            <select className="select" name="access" value={access} onChange={(e) => setAccess(e.target.value as 'hq' | 'regie')}>
              <option value="hq">Siège : une enseigne</option>
              <option value="regie">Régie : toutes les enseignes</option>
            </select>
          </label>
          {access === 'hq' && (
            <label className="field">
              <span>Enseigne</span>
              <select className="select" name="org_id" defaultValue={orgId}>
                {orgs.map((o) => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        <p className="sub" style={{ margin: 0 }}>
          {access === 'hq'
            ? 'Le siège voit son enseigne seule : il gère ses spots et ses boutiques, et consulte la musique sans la modifier.'
            : 'La régie voit et règle tout, toutes enseignes confondues, émetteur et équipe compris.'}
        </p>
        <div className="actions" style={{ alignItems: 'center' }}>
          <button className="btn btn-primary" type="submit" disabled={pending}>{pending ? 'Invitation…' : 'Inviter'}</button>
          {state?.error && <span className="small" style={{ color: 'var(--danger)' }}>{state.error}</span>}
        </div>
      </form>
      {state?.ok && <div className="notice" role="status">{state.ok}</div>}
      {state?.link && (
        <div className="actions" style={{ alignItems: 'center' }}>
          <code className="small" style={{ wordBreak: 'break-all', flex: '1 1 320px' }}>{state.link}</code>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={async () => {
              await navigator.clipboard.writeText(state.link!);
              setCopied(true);
            }}
          >
            {copied ? 'Copié' : 'Copier le lien'}
          </button>
        </div>
      )}
    </div>
  );
}
