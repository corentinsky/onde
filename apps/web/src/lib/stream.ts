import 'server-only';
import { effectiveMix, gainFor, type CrossfadeMode } from '@onde/audio';
import { ambienceAt, emptyRotation, localTimeIn, nextTrack, overlayDue, pickOverlay, scheduleActive, seededRng, streamSeed, type Playlist, type PlayedTrack, type RotationState } from '@onde/rules';
import { allRows, chunks, inChunks } from './batch';
import type { supabaseService } from './supabase/server';
import { trackUrl } from './library';
import { playableIds } from './rotation';

type SB = ReturnType<typeof supabaseService>;

/** Un émetteur vu dans les 3 dernières minutes est considéré en service. */
export const EMITTER_ONLINE_MS = 3 * 60_000;

export const slug = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'flux';

export interface StreamRow {
  org_id: string;
  mount: string;
  enabled: boolean;
  default_ambience_id: string | null;
  rotation_state: RotationState | Record<string, never>;
}

/** Une enseigne = un flux. Crée les flux manquants et renvoie ceux à diffuser (enseignes qui ont de la musique programmée). */
export async function ensureStreams(sb: SB): Promise<{ org_id: string; mount: string; name: string }[]> {
  const [{ data: orgs, error: e1 }, { data: streams, error: e2 }, { data: lists, error: e3 }] = await Promise.all([
    sb.from('organizations').select('id, name').order('name'),
    sb.from('streams').select('org_id, mount, enabled'),
    // Enseignes qui ont au moins une liste active avec des titres : les autres n’ont rien à diffuser.
    sb.from('playlists').select('org_id, playlist_tracks!inner(track_id)').eq('enabled', true).limit(1, { foreignTable: 'playlist_tracks' })
  ]);
  if (e1 || e2 || e3) throw e1 ?? e2 ?? e3;
  const byOrg = new Map((streams ?? []).map((s) => [s.org_id as string, s]));
  const taken = new Set((streams ?? []).map((s) => s.mount as string));
  for (const o of orgs ?? []) {
    if (byOrg.has(o.id)) continue;
    let mount = slug(o.name);
    if (taken.has(mount)) mount = `${mount}-${(o.id as string).slice(0, 4)}`;
    const { data, error } = await sb.from('streams').insert({ org_id: o.id, mount }).select('org_id, mount, enabled').single();
    if (error) throw error;
    taken.add(mount);
    byOrg.set(o.id, data);
  }
  const withMusic = new Set((lists ?? []).map((l) => l.org_id as string));
  return (orgs ?? [])
    .filter((o) => withMusic.has(o.id) && byOrg.get(o.id)?.enabled)
    .map((o) => ({ org_id: o.id as string, mount: byOrg.get(o.id)!.mount as string, name: o.name as string }));
}

const clean = (s: string) => s.replace(/["\\\n\r]/g, ' ').trim();
const n2 = (v: number) => (Math.round(v * 100) / 100).toFixed(2);

/**
 * Nom du fichier sur le disque de l’émetteur (« onde:<nom>|<lien signé> ») : l’émetteur le garde en cache
 * et ne le télécharge qu’une fois. Un fichier déposé ne change jamais : son chemin suffit à l’identifier.
 * L’extension est donnée à part, car le lien signé ne permet pas de la deviner.
 */
export function cacheName(storagePath: string, trackId: string): string {
  const dot = storagePath.lastIndexOf('.');
  const ext = (dot > 0 ? storagePath.slice(dot + 1) : '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'mp3';
  const stem = (dot > 0 ? storagePath.slice(0, dot) : storagePath).replace(/[^A-Za-z0-9_-]/g, '_').slice(-100).replace(/^[_-]+/, '');
  return `${stem.length >= 8 ? stem : trackId.replace(/[^A-Za-z0-9-]/g, '')}.${ext.length >= 2 ? ext : 'mp3'}`;
}

interface PlayRow {
  id: string;
  track_id: string | null;
  playlist_id: string | null;
  title: string;
  artist: string;
  is_jingle: boolean;
  queued_at: string;
  started_at: string | null;
  overlay_track_id: string | null;
  duration_sec: number | string | null;
  cross_sec: number | string | null;
}

/** Tout ce qu’il faut pour choisir les titres d’un flux : listes, titres, journée type, historique, état des tirages. */
async function loadStream(sb: SB, orgId: string) {
  const [{ data: stream }, { data: ambiences }, { data: dayparts }, { data: playlists }, { data: store }, { data: recent }] = await Promise.all([
    sb.from('streams').select('org_id, mount, enabled, default_ambience_id, rotation_state').eq('org_id', orgId).maybeSingle(),
    sb.from('ambiences').select('id, name, crossfade_mode, crossfade_sec, target_lufs, title_separation_min, artist_separation_min').eq('org_id', orgId).order('name'),
    sb.from('dayparts').select('id, name, ambience_id, start_time, end_time, days, position').eq('org_id', orgId).order('position').order('start_time'),
    sb.from('playlists').select('*').eq('org_id', orgId).eq('enabled', true),
    sb.from('stores').select('timezone').eq('org_id', orgId).order('name').limit(1).maybeSingle(),
    sb
      .from('stream_plays')
      .select('id, track_id, playlist_id, title, artist, is_jingle, queued_at, started_at, overlay_track_id, duration_sec, cross_sec')
      .eq('org_id', orgId)
      .order('queued_at', { ascending: false })
      .limit(300)
  ]);
  if (!stream?.enabled || !ambiences?.length) return null;

  // Titres des listes (toutes tailles) et leurs réglages.
  const listIds = (playlists ?? []).map((p) => p.id as string);
  const items = (
    await Promise.all(
      chunks(listIds, 50).map((ids) =>
        allRows<{ playlist_id: string; track_id: string; rested_until: string | null }>((from, to) =>
          sb.from('playlist_tracks').select('playlist_id, track_id, rested_until').in('playlist_id', ids).order('playlist_id').order('position').order('track_id').range(from, to)
        )
      )
    )
  ).flat();
  const rows = await inChunks([...new Set(items.map((i) => i.track_id))], (ids) =>
    sb
      .from('tracks')
      .select('id, storage_path, location, title, artist, isrc, cue_in, cue_out, cross_start, fade_in, fade_out, integrated_lufs, peak_dbfs')
      .in('id', ids)
      .eq('enabled', true)
  );
  const trackById = new Map(rows.map((t) => [t.id as string, t]));
  // Titres au repos (rotation automatique) écartés ; une liste entièrement au repos reste jouée.
  const grouped = new Map<string, typeof items>();
  for (const it of items) {
    if (!trackById.has(it.track_id)) continue;
    const l = grouped.get(it.playlist_id);
    if (l) l.push(it);
    else grouped.set(it.playlist_id, [it]);
  }
  const byList = new Map([...grouped].map(([id, l]) => [id, playableIds(l)]));
  const toMin = (t: string | null) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : null);
  const lists = (playlists ?? []).map((p) => ({
    id: p.id as string,
    ambienceId: p.ambience_id as string,
    name: p.name as string,
    type: p.type,
    weight: p.weight as number,
    order: p.play_order,
    everySongs: p.every_songs,
    everyMinutes: p.every_minutes,
    minuteOfHour: p.minute_of_hour,
    schedule: { startMin: toMin(p.start_time), endMin: toMin(p.end_time), days: p.days, startDate: p.start_date, endDate: p.end_date },
    avoidDuplicates: p.avoid_duplicates as boolean,
    isJingle: p.is_jingle as boolean,
    isOverlay: Boolean(p.is_overlay),
    enabled: true,
    trackIds: byList.get(p.id as string) ?? []
  })) as (Playlist & { ambienceId: string; isOverlay: boolean })[];
  const metas = new Map(rows.map((t) => [t.id as string, { id: t.id as string, title: t.title as string, artist: t.artist as string }]));

  // Journée type : ambiance du créneau, sinon celle du flux, sinon les autres. Le flux ne s’arrête jamais.
  const parts = (dayparts ?? []).map((d) => ({ id: d.id, name: d.name, ambienceId: d.ambience_id, startMin: toMin(d.start_time)!, endMin: toMin(d.end_time)!, days: d.days }));
  const fallback = (stream.default_ambience_id as string | null) ?? (ambiences[0].id as string);
  const saved = stream.rotation_state as (Partial<RotationState> & { seq?: number }) | null;
  const state: RotationState = saved && 'shuffle' in saved ? { shuffle: saved.shuffle ?? {}, pointer: saved.pointer ?? {} } : emptyRotation();
  return {
    orgId,
    ambiences,
    lists,
    metas,
    trackById,
    parts,
    fallback,
    timeZone: (store?.timezone as string | null) ?? 'Europe/Paris',
    // Passages du flux, du plus ancien au plus récent.
    plays: ((recent ?? []) as PlayRow[]).reverse(),
    state,
    // Rang du prochain tirage : chaque titre est tiré avec sa propre graine (voir streamSeed).
    seq: Number(saved?.seq ?? 0) || 0
  };
}

type LoadedStream = NonNullable<Awaited<ReturnType<typeof loadStream>>>;

const historyOf = (plays: PlayRow[], atOf: (p: PlayRow) => number = (p) => Date.parse(p.started_at ?? p.queued_at)): PlayedTrack[] =>
  plays.map((h) => ({ trackId: h.track_id ?? '', playlistId: h.playlist_id, at: atOf(h), title: h.title, artist: h.artist, isJingle: h.is_jingle }));

/** Heure à laquelle le passage suivant démarre : début + durée − chevauchement. */
const endOf = (p: { duration_sec: unknown; cross_sec: unknown }, start: number) => start + (Number(p.duration_sec ?? 0) - Number(p.cross_sec ?? 0)) * 1000;

/** Titre qui démarre à `startAt` : ambiance du créneau, puis tirage de rang `seq`, reproductible. */
function pickAt(s: LoadedStream, startAt: number, history: PlayedTrack[], state: RotationState, seq: number) {
  const local = localTimeIn(new Date(startAt), s.timeZone);
  const { ambienceId } = ambienceAt(s.parts, local, s.fallback);
  const order = [ambienceId, s.fallback, ...s.ambiences.map((a) => a.id as string)].filter((id, i, a): id is string => !!id && a.indexOf(id) === i);
  const rng = seededRng(streamSeed(s.orgId, seq));
  for (const id of order) {
    const amb = s.ambiences.find((a) => a.id === id);
    if (!amb) continue;
    const choice = nextTrack({
      now: startAt,
      local,
      playlists: s.lists.filter((p) => p.ambienceId === id && !p.isOverlay),
      tracks: s.metas,
      history,
      state,
      rng,
      rules: { titleSeparationMin: amb.title_separation_min as number, artistSeparationMin: amb.artist_separation_min as number }
    });
    if (!choice) continue;
    const t = s.trackById.get(choice.track.id)!;
    const mix = effectiveMix(
      { cueIn: Number(t.cue_in), cueOut: Number(t.cue_out), crossStart: Number(t.cross_start), fadeIn: Number(t.fade_in), fadeOut: Number(t.fade_out) },
      amb.crossfade_mode as CrossfadeMode,
      Number(amb.crossfade_sec)
    );
    const cross = Math.max(0, Math.min(30, mix.cueOut - mix.crossStart));
    return { id, amb, local, choice, t, mix, cross };
  }
  return null;
}

/**
 * Prochain titre du flux d’une enseigne, au format d’une requête annotée Liquidsoap :
 * points d’entrée et de sortie, durée de l’enchaînement, fondus, gain de normalisation.
 * Le titre est inscrit dans l’historique du flux dès qu’il est choisi.
 */
export async function nextForStream(sb: SB, orgId: string): Promise<string | null> {
  const s = await loadStream(sb, orgId);
  if (!s) return null;

  // Heure à laquelle ce titre démarrera : à l’enchaînement du titre en cours.
  const last = s.plays[s.plays.length - 1] ?? null;
  const now = Date.now();
  const startAt = last ? Math.min(now + 15 * 60_000, Math.max(now, endOf(last, last.started_at ? Date.parse(last.started_at) : now))) : now;

  const pick = pickAt(s, startAt, historyOf(s.plays), s.state, s.seq);
  if (!pick) return null;
  const { id, amb, local, choice, t, mix, cross } = pick;
  const gain = t.integrated_lufs == null ? 0 : gainFor(Number(t.integrated_lufs), Number(t.peak_dbfs ?? -1), Number(amb.target_lufs));

  // Voix posée sur l’intro : liste « voix » de l’ambiance, active à cette heure, dont le tour est venu.
  const overlayHistory = s.plays.map((h) => ({ isJingle: h.is_jingle, overlayId: h.overlay_track_id }));
  let overlay: { id: string; key: string; source: string; gain: number; delay: number } | null = null;
  if (!choice.playlist.isJingle) {
    const voices = s.lists.find((p) => p.ambienceId === id && p.isOverlay && p.trackIds.length > 0 && scheduleActive(p.schedule, local) && overlayDue(p.everySongs, overlayHistory));
    const vid = voices ? pickOverlay(voices.trackIds, overlayHistory) : null;
    const v = vid ? s.trackById.get(vid) : undefined;
    if (v) {
      const vUrl = await trackUrl(sb, { storage_path: v.storage_path as string, location: v.location as string }, 60 * 60 * 3);
      const vSource = vUrl ?? (v.location === 'emitter' ? 'local' : null);
      // Départ juste après le chevauchement avec le titre précédent, quand le titre est seul.
      if (vSource)
        overlay = {
          id: v.id as string,
          key: cacheName(v.storage_path as string, v.id as string),
          source: vSource,
          gain: v.integrated_lufs == null ? 0 : gainFor(Number(v.integrated_lufs), Number(v.peak_dbfs ?? -1), Number(amb.target_lufs)),
          delay: Math.min(6, Number(last?.cross_sec ?? 0)) + 0.3
        };
    }
  }

  const [{ data: play, error }, fileUrl] = await Promise.all([
    sb
      .from('stream_plays')
      .insert({
        org_id: orgId,
        ambience_id: id,
        track_id: t.id,
        playlist_id: choice.playlist.id,
        title: t.title,
        artist: t.artist,
        isrc: t.isrc,
        is_jingle: Boolean(choice.playlist.isJingle),
        duration_sec: Math.round((mix.cueOut - mix.cueIn) * 100) / 100,
        cross_sec: Math.round(cross * 100) / 100,
        overlay_track_id: overlay?.id ?? null
      })
      .select('id')
      .single(),
    trackUrl(sb, { storage_path: t.storage_path as string, location: t.location as string }, 60 * 60 * 3)
  ]);
  if (error) throw error;
  // Titre rangé sur le serveur de l’émetteur : il le lit sur son disque (« local ») ; sinon lien signé.
  const source = fileUrl ?? (t.location === 'emitter' ? 'local' : null);
  if (!source) return null;
  await sb.from('streams').update({ rotation_state: { ...choice.state, seq: s.seq + 1 } }).eq('org_id', orgId);

  const meta: [string, string][] = [
    ['title', clean(t.title as string)],
    ['artist', clean(t.artist as string)],
    ['onde_play', play.id as string],
    ['liq_cue_in', n2(mix.cueIn)],
    ['liq_cue_out', n2(mix.cueOut)],
    ['liq_cross_duration', n2(cross)],
    ['liq_fade_in', n2(Math.max(0.01, mix.fadeIn))],
    ['liq_fade_out', n2(Math.max(0.01, cross))],
    ['liq_amplify', `${n2(gain)} dB`],
    ...(overlay
      ? ([
          ['onde_overlay', `${overlay.key}|${overlay.source}`],
          ['onde_overlay_gain', n2(overlay.gain)],
          ['onde_overlay_delay', n2(overlay.delay)]
        ] as [string, string][])
      : [])
  ];
  return `annotate:${meta.map(([k, v]) => `${k}="${v}"`).join(',')}:onde:${cacheName(t.storage_path as string, t.id as string)}|${source}`;
}

export interface UpcomingTrack {
  /** Début (ms epoch) : réel pour le titre en cours, prévu pour les suivants. */
  at: number;
  title: string;
  artist: string;
  isJingle: boolean;
  ambience: string;
  /** En cours, déjà envoyé à l’émetteur, ou tiré d’avance. */
  status: 'playing' | 'queued' | 'planned';
}

/**
 * Titres du flux d’une enseigne : celui en cours, celui que l’émetteur a déjà en réserve, puis les suivants,
 * tirés d’avance avec les mêmes graines que l’émetteur. L’annonce tient tant que rien ne change d’ici là
 * (listes, titres, journée type, réglages de l’ambiance).
 */
export async function upcomingForStream(sb: SB, orgId: string, count = 10): Promise<UpcomingTrack[]> {
  const s = await loadStream(sb, orgId);
  if (!s) return [];
  const ambName = new Map(s.ambiences.map((a) => [a.id as string, a.name as string]));
  const listAmb = new Map(s.lists.map((p) => [p.id, p.ambienceId]));
  const nameOf = (playlistId: string | null) => ambName.get(listAmb.get(playlistId ?? '') ?? '') ?? '';
  const now = Date.now();
  const out: UpcomingTrack[] = [];

  let iCur = -1;
  for (let i = s.plays.length - 1; i >= 0; i--)
    if (s.plays[i].started_at) {
      iCur = i;
      break;
    }
  let at = now;
  if (iCur >= 0) {
    const cur = s.plays[iCur];
    const start = Date.parse(cur.started_at!);
    out.push({ at: start, title: cur.title, artist: cur.artist, isJingle: cur.is_jingle, ambience: nameOf(cur.playlist_id), status: 'playing' });
    at = Math.max(now, endOf(cur, start));
  }
  // Déjà envoyés à l’émetteur, pas encore démarrés : ils passent dans l’ordre, à leur heure prévue.
  const predicted = new Map<string, number>();
  for (const p of s.plays.slice(iCur + 1)) {
    predicted.set(p.id, at);
    out.push({ at, title: p.title, artist: p.artist, isJingle: p.is_jingle, ambience: nameOf(p.playlist_id), status: 'queued' });
    at = Math.max(now, endOf(p, at));
  }

  // Les suivants : mêmes tirages que l’émetteur, rang après rang.
  const history = historyOf(s.plays, (p) => predicted.get(p.id) ?? Date.parse(p.started_at ?? p.queued_at));
  let state = s.state;
  for (let seq = s.seq; seq < s.seq + count; seq++) {
    const pick = pickAt(s, at, history, state, seq);
    if (!pick) break;
    const { t, choice, mix, cross, amb } = pick;
    out.push({ at, title: t.title as string, artist: t.artist as string, isJingle: Boolean(choice.playlist.isJingle), ambience: amb.name as string, status: 'planned' });
    history.push({ trackId: t.id as string, playlistId: choice.playlist.id, at, title: t.title as string, artist: t.artist as string, isJingle: choice.playlist.isJingle });
    state = choice.state;
    at += (Math.round((mix.cueOut - mix.cueIn) * 100) / 100 - Math.round(cross * 100) / 100) * 1000;
  }
  return out;
}

/** Titres récents et à venir d’un flux, pour les lecteurs (repérage et historique par boutique). */
export async function streamPlays(sb: SB, orgId: string, limit = 8) {
  const { data } = await sb
    .from('stream_plays')
    .select('id, track_id, playlist_id, title, artist, isrc, is_jingle, duration_sec, cross_sec, queued_at, started_at')
    .eq('org_id', orgId)
    .order('queued_at', { ascending: false })
    .limit(limit);
  return (data ?? []).map((p) => ({ ...p, duration_sec: Number(p.duration_sec ?? 0), cross_sec: Number(p.cross_sec ?? 0) }));
}

/**
 * Les lecteurs sont servis en HTTPS : un navigateur n’y lit un flux qu’en HTTPS, ou en HTTP sur la machine
 * elle-même (test sur un Mac). Une autre adresse en HTTP ferait échouer le lecteur à chaque essai.
 */
export function playableAddress(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

/** Adresse du flux de l’enseigne si un émetteur est en service. */
export async function ondeStreamUrl(sb: SB, orgId: string): Promise<{ name: string; url: string } | null> {
  const [{ data: stream }, { data: emitter }, { data: org }] = await Promise.all([
    sb.from('streams').select('mount, enabled').eq('org_id', orgId).maybeSingle(),
    sb.from('emitters').select('public_url, last_seen_at').not('public_url', 'is', null).order('last_seen_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle(),
    sb.from('organizations').select('name').eq('id', orgId).single()
  ]);
  if (!stream?.enabled || !emitter?.public_url || !emitter.last_seen_at) return null;
  if (Date.now() - Date.parse(emitter.last_seen_at as string) > EMITTER_ONLINE_MS) return null;
  if (!playableAddress(emitter.public_url as string)) return null;
  return { name: (org?.name as string) ?? 'Flux', url: `${(emitter.public_url as string).replace(/\/+$/, '')}/${stream.mount}` };
}
