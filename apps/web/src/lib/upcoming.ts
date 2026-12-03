import 'server-only';
import { breaksOnTimeline, buildRequests, localTimeIn, toRules, type Break, type Origin, type PlayedSpot, type ScheduleSpot } from '@onde/rules';
import type { UpcomingTrack } from './stream';
import type { supabaseService } from './supabase/server';

type SB = ReturnType<typeof supabaseService>;

export interface UpcomingSpot {
  /** Après quel élément de la suite (index dans la liste des titres) ; −1 : pendant le titre en cours. */
  after: number;
  at: number;
  kind: Break['kind'];
  spotId: string;
  title: string;
  origin: Origin;
  durationSec: number;
  /** Boutiques équipées d’un lecteur qui le passeront à cet endroit. */
  stores: string[];
  allStores: boolean;
}

/**
 * Spots que les lecteurs des boutiques placeront entre les titres à venir du flux : pour chaque boutique
 * équipée, ses spots du jour (national, région, boutique), ce qu’elle a déjà passé, et les règles de diffusion,
 * exactement comme son lecteur (breaksOnTimeline → planBreaks). Regroupés quand plusieurs boutiques font pareil.
 */
export async function upcomingSpots(sb: SB, orgId: string, upcoming: UpcomingTrack[]): Promise<UpcomingSpot[]> {
  if (upcoming.length < 2) return [];
  // Fin de chaque élément = début du suivant (le dernier, sans fin connue, sert de borne).
  const ends = upcoming.slice(1).map((u) => u.at);
  const now = Date.now();
  const since = new Date(now - 26 * 3_600_000).toISOString();
  const [{ data: rules }, { data: org }, { data: stores }, { data: devices }, { data: targets }, { data: logs }] = await Promise.all([
    sb.from('broadcast_rules').select('*').eq('org_id', orgId).maybeSingle(),
    sb.from('organizations').select('hq_spots_enabled').eq('id', orgId).single(),
    sb.from('stores').select('id, name, region_id, timezone').eq('org_id', orgId).order('name'),
    sb.from('devices').select('store_id, stores!inner(org_id)').eq('stores.org_id', orgId).not('token_hash', 'is', null),
    sb
      .from('spot_targets')
      .select('scope, region_id, store_id, spots!inner(id, org_id, origin, title, duration_sec, mode, status, starts_on, ends_on, daily_start, daily_end, every_min, fixed_times, window_min)')
      .eq('spots.org_id', orgId)
      .eq('spots.status', 'approved'),
    sb.from('play_logs').select('store_id, spot_id, scheduled_for, played_at, status').eq('org_id', orgId).gte('created_at', since).limit(5000)
  ]);

  const equipped = new Set((devices ?? []).map((d) => d.store_id as string));
  const list = (stores ?? []).filter((s) => equipped.has(s.id as string));
  if (!list.length) return [];
  const r = toRules(rules);
  type S = ScheduleSpot & { starts_on: string | null; ends_on: string | null };
  const durationOf = new Map<string, number>();
  for (const t of targets ?? []) {
    const s = t.spots as unknown as S;
    durationOf.set(s.id, Number(s.duration_sec));
  }

  const grouped = new Map<string, UpcomingSpot>();
  for (const st of list) {
    const lt = localTimeIn(new Date(now), (st.timezone as string | null) ?? 'Europe/Paris');
    const dayStart = Math.floor(now / 60_000) * 60_000 - lt.minuteOfDay * 60_000;
    // Mêmes spots que ceux que reçoit le lecteur de cette boutique (GET /api/device/schedule).
    const seen = new Set<string>();
    const spots = (targets ?? [])
      .filter((t) => t.scope === 'all' || (t.scope === 'region' && t.region_id === st.region_id) || (t.scope === 'store' && t.store_id === st.id))
      .map((t) => t.spots as unknown as S)
      .filter((s) => (!s.starts_on || s.starts_on <= lt.date) && (!s.ends_on || s.ends_on >= lt.date))
      .filter((s) => (org?.hq_spots_enabled === false ? s.origin === 'store' || s.origin === 'emergency' : true))
      .filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
    const mine = (logs ?? []).filter((l) => l.store_id === st.id && l.spot_id);
    const handled = new Set(mine.filter((l) => l.scheduled_for).map((l) => `${l.spot_id}|${Date.parse(l.scheduled_for as string)}`));
    const history: PlayedSpot[] = mine
      .filter((l) => l.status === 'played' && l.played_at)
      .map((l) => ({ spotId: l.spot_id as string, at: Date.parse(l.played_at as string), durationSec: durationOf.get(l.spot_id as string) ?? 0 }));
    const requests = buildRequests(spots, dayStart).filter((q) => !handled.has(`${q.spotId}|${q.requestedAt}`));

    for (const b of breaksOnTimeline({ now, ends, requests, rules: r, history })) {
      for (const it of b.items) {
        const key = `${b.after}|${b.kind}|${it.request.spotId}`;
        const cur = grouped.get(key);
        if (cur) {
          if (!cur.stores.includes(st.name as string)) cur.stores.push(st.name as string);
        } else
          grouped.set(key, {
            after: b.after,
            at: b.kind === 'between_tracks' ? ends[b.after] : b.at,
            kind: b.kind,
            spotId: it.request.spotId,
            title: it.request.title,
            origin: it.request.origin,
            durationSec: it.request.durationSec,
            stores: [st.name as string],
            allStores: false
          });
      }
    }
  }
  for (const g of grouped.values()) g.allStores = g.stores.length === list.length;
  return [...grouped.values()].sort((a, b) => a.after - b.after || a.at - b.at);
}
