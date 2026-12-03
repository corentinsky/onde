'use client';

/**
 * Dépôt de morceaux : lecture des étiquettes, décodage et analyse dans le navigateur
 * (volume EBU R128, points de mix), puis envoi du fichier et de l’analyse.
 */
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { analyze, gainFor, type Analysis } from '@onde/audio';
import { browserClient, browserConfigured } from '@/lib/supabase/browser';
import { keepAsIs, toMp3 } from './toMp3';
import { discardUpload, prepareUpload } from './library-actions';

interface Item {
  name: string;
  status: 'waiting' | 'reading' | 'analysing' | 'compressing' | 'uploading' | 'done' | 'error';
  message?: string;
  result?: { title: string; artist: string; a: Analysis };
  kind?: 'music' | 'jingle' | 'voice';
}

const label: Record<Item['status'], string> = {
  waiting: 'En attente',
  reading: 'Lecture des étiquettes…',
  analysing: 'Analyse du son…',
  compressing: 'Compression en MP3…',
  uploading: 'Envoi…',
  done: 'Prêt',
  error: 'Erreur'
};

function fromFileName(name: string) {
  const base = name.replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ');
  const m = base.match(/^(.*?)\s+-\s+(.*)$/);
  return m ? { artist: m[1].trim(), title: m[2].trim() } : { artist: '', title: base.trim() };
}

const AUDIO = /\.(mp3|wav|flac|m4a|aac|ogg|opus|aif|aiff)$/i;
/** Fichiers audio seulement (un dossier contient souvent des pochettes et des fichiers cachés), par ordre de chemin. */
const audioOnly = (files: File[]) =>
  files
    .filter((f) => AUDIO.test(f.name) && !f.name.startsWith('.'))
    .sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, 'fr', { numeric: true }));

/** Fichiers déposés, dossiers parcourus en profondeur. */
async function droppedAudio(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items ?? [])
    .map((it) => (it.kind === 'file' ? it.webkitGetAsEntry?.() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return audioOnly(Array.from(dt.files));
  const out: File[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      out.push(await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)));
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // readEntries rend les fichiers par paquets : on relit jusqu’à une réponse vide.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const e of batch) await walk(e);
    }
  };
  for (const e of entries) await walk(e);
  return audioOnly(out);
}

type Kind = 'music' | 'jingle' | 'voice';
const KINDS: { kind: Kind; label: string; title: string; hint: string; none: string }[] = [
  { kind: 'music', label: 'Musique', title: 'Déposez vos morceaux ou un dossier', hint: 'Les titres de la programmation musicale.', none: '' },
  {
    kind: 'jingle',
    label: 'Jingles',
    title: 'Déposez vos jingles',
    hint: 'Habillage de l’enseigne : ils vont dans une liste de jingles et passent entre deux titres, jamais dans la rotation musicale.',
    none: 'Aucune liste de jingles dans cette enseigne : créez-en une dans Ambiances et listes (type « Une fois tous les X titres », case Jingle cochée).'
  },
  {
    kind: 'voice',
    label: 'Voix a cappella',
    title: 'Déposez vos voix',
    hint: 'Voix courtes posées sur l’intro d’un titre (signature chuchotée, nom de l’enseigne). Elles vont dans une liste « voix ».',
    none: 'Aucune liste « voix posée sur l’intro » dans cette enseigne : créez-en une dans Ambiances et listes.'
  }
];

export function Uploader({ playlists }: { playlists: { id: string; label: string; kind: Kind }[] }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState('');
  const [nature, setNature] = useState<Kind>('music');
  const mode = KINDS.find((k) => k.kind === nature)!;
  const lists = playlists.filter((p) => p.kind === nature);
  const choose = (k: Kind) => {
    setNature(k);
    // Jingles et voix vont toujours dans une liste : la seule de l’enseigne est choisie d’office.
    const own = playlists.filter((p) => p.kind === k);
    setTarget(k !== 'music' && own.length === 1 ? own[0].id : '');
  };

  const update = (i: number, patch: Partial<Item>) => setItems((list) => list.map((it, k) => (k === i ? { ...it, ...patch } : it)));

  async function process(files: File[]) {
    const audio = files.filter((f) => f.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|aac|ogg)$/i.test(f.name));
    if (!audio.length) return;
    const start = items.length;
    setItems((list) => [...list, ...audio.map((f) => ({ name: f.name, status: 'waiting' as const, kind: nature }))]);
    setBusy(true);
    const ctx = new AudioContext();
    // Les titres déposés s’ajoutent à la fin de la liste choisie, dans l’ordre du dépôt.
    const list = target;
    const kind = nature;
    let pos = 1;
    if (list && browserConfigured) {
      const { data: last } = await browserClient().from('playlist_tracks').select('position').eq('playlist_id', list).order('position', { ascending: false }).limit(1).maybeSingle();
      pos = (last?.position ?? 0) + 1;
    }
    for (let k = 0; k < audio.length; k++) {
      const file = audio[k];
      const i = start + k;
      try {
        update(i, { status: 'reading' });
        let meta = { ...fromFileName(file.name), album: '', genre: '', year: null as number | null, isrc: null as string | null };
        try {
          const { parseBlob } = await import('music-metadata');
          const { common } = await parseBlob(file, { skipCovers: true });
          meta = {
            title: common.title || meta.title,
            artist: common.artist || meta.artist,
            album: common.album || '',
            genre: common.genre?.[0] || '',
            year: common.year ?? null,
            isrc: common.isrc?.[0] ?? null
          };
        } catch {
          /* pas d’étiquettes lisibles : on garde le nom du fichier */
        }

        update(i, { status: 'analysing' });
        const buf = await ctx.decodeAudioData(await file.arrayBuffer());
        const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
        const a = analyze(channels, buf.sampleRate);
        if (a.warnings.includes('silent')) throw new Error('Fichier silencieux');

        if (!browserConfigured) {
          update(i, { status: 'done', message: 'Analyse seulement (mode démo)', result: { title: meta.title, artist: meta.artist, a } });
          continue;
        }
        // Fichier lourd (WAV, FLAC, MP3 à fort débit) : MP3 192 kb/s, quatre à huit fois plus léger.
        let body: Blob = file;
        let ext = (file.name.split('.').pop() || 'mp3').toLowerCase();
        if (!keepAsIs(file, a.durationSec)) {
          update(i, { status: 'compressing', result: { title: meta.title, artist: meta.artist, a } });
          body = await toMp3(buf, (p) => update(i, { message: `Compression en MP3… ${p} %` }));
          ext = 'mp3';
        }
        update(i, { status: 'uploading', message: undefined, result: { title: meta.title, artist: meta.artist, a } });
        const sb = browserClient();
        const contentType = body === file ? file.type || 'audio/mpeg' : 'audio/mpeg';
        // Sur le serveur de l’émetteur quand il garde la bibliothèque, sinon dans le stockage Supabase.
        const target = await prepareUpload(ext);
        const path = target.path;
        if (target.kind === 'emitter') {
          const res = await fetch(target.url, { method: 'PUT', body, headers: { 'Content-Type': contentType } }).catch(() => null);
          if (!res?.ok) throw new Error(res ? `Le serveur a refusé le fichier (${res.status})` : 'Serveur de l’émetteur injoignable');
        } else {
          const up = await sb.storage.from('music').upload(path, body, { contentType, upsert: false });
          if (up.error) throw new Error(up.error.message);
        }
        const { data: row, error } = await sb
          .from('tracks')
          .insert({
            storage_path: path,
            location: target.kind,
            file_name: file.name,
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            genre: meta.genre,
            year: meta.year,
            isrc: meta.isrc,
            duration_sec: a.durationSec,
            sample_rate: a.sampleRate,
            channels: a.channels,
            integrated_lufs: Number.isFinite(a.integratedLufs) ? a.integratedLufs : null,
            loudness_range_lu: a.loudnessRangeLu,
            peak_dbfs: Number.isFinite(a.peakDbfs) ? a.peakDbfs : null,
            cue_in: a.cueIn,
            cue_out: a.cueOut,
            cross_start: a.crossStart,
            fade_in: a.fadeIn,
            fade_out: a.fadeOut,
            waveform: a.waveform,
            warnings: a.warnings,
            analysis_version: a.version,
            kind
          })
          .select('id')
          .single();
        if (error) {
          if (target.kind === 'emitter') await discardUpload(path).catch(() => undefined);
          else await sb.storage.from('music').remove([path]);
          throw new Error(error.message);
        }
        if (list) {
          const { error: listError } = await sb.from('playlist_tracks').insert({ playlist_id: list, track_id: row.id, position: pos++ });
          if (listError) {
            update(i, { status: 'done', message: `Dans la bibliothèque, mais pas dans la liste : ${listError.message}` });
            continue;
          }
        }
        update(i, { status: 'done' });
      } catch (e) {
        update(i, { status: 'error', message: (e as Error).message });
      }
    }
    await ctx.close();
    setBusy(false);
    router.refresh();
  }

  return (
    <section className="card">
      <div
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={async (e) => { e.preventDefault(); setOver(false); process(await droppedAudio(e.dataTransfer)); }}
        style={{ border: `1.5px dashed ${over ? 'var(--accent)' : 'var(--line-strong)'}`, background: over ? '#eef5ff' : 'var(--surface-2)', borderRadius: 18, padding: '28px 24px', textAlign: 'center' }}
      >
        <div className="segmented" role="group" aria-label="Ce que vous importez" style={{ marginBottom: 14 }}>
          {KINDS.map((k) => (
            <button key={k.kind} type="button" aria-pressed={nature === k.kind} disabled={busy} onClick={() => choose(k.kind)}>
              {k.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: 18, fontWeight: 600 }}>{mode.title}</div>
        <p className="sub" style={{ margin: '6px auto 16px', maxWidth: 560 }}>
          {mode.hint} MP3, WAV, FLAC, M4A, analysés dans votre navigateur (volume EBU R128, crête, début et fin, chevauchement) ; les fichiers lourds
          sont compressés en MP3 192 kb/s avant l’envoi.
        </p>
        <div className="actions" style={{ justifyContent: 'center', alignItems: 'center' }}>
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => input.current?.click()}>Choisir des fichiers</button>
          <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => folder.current?.click()}>Choisir un dossier</button>
          {lists.length > 0 && (
            <select className="select" style={{ width: 'auto' }} value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Ajouter à une liste">
              <option value="">Sans liste pour l’instant</option>
              {lists.map((p) => <option key={p.id} value={p.id}>Ajouter à : {p.label}</option>)}
            </select>
          )}
        </div>
        {nature !== 'music' && lists.length === 0 && <p className="small" style={{ color: 'var(--warn-text)', margin: '12px auto 0', maxWidth: 560 }}>{mode.none}</p>}
        <input ref={input} type="file" accept="audio/*,.mp3,.wav,.flac,.m4a,.aac,.ogg" multiple hidden onChange={(e) => { process(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        {/* Dossier entier, sous-dossiers compris : seuls les fichiers audio sont gardés. */}
        <input
          ref={(el) => {
            folder.current = el;
            el?.setAttribute('webkitdirectory', '');
            el?.setAttribute('directory', '');
          }}
          type="file"
          multiple
          hidden
          onChange={(e) => { process(audioOnly(Array.from(e.target.files ?? []))); e.target.value = ''; }}
        />
      </div>
      {items.length > 0 && (
        <div className="table-wrap">
          <table className="table" aria-live="polite">
            <thead><tr><th>Fichier</th><th>Nature</th><th>État</th><th>Volume</th><th>Gain à −18</th><th>Début</th><th>Chevauchement</th><th>Fin</th></tr></thead>
            <tbody>
              {items.map((it, k) => {
                const a = it.result?.a;
                return (
                  <tr key={k}>
                    <td style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.result ? `${it.result.artist ? `${it.result.artist} – ` : ''}${it.result.title}` : it.name}</td>
                    <td>{it.kind && it.kind !== 'music' ? <span className={`kind kind-${it.kind}`}>{it.kind === 'jingle' ? 'Jingle' : 'Voix'}</span> : <span className="small muted">Musique</span>}</td>
                    <td><span className="status" style={{ color: it.status === 'error' ? 'var(--danger)' : 'inherit' }}><span className="dot" style={{ background: it.status === 'done' ? 'var(--ok)' : it.status === 'error' ? 'var(--danger)' : 'var(--warn)' }} />{it.message ?? label[it.status]}</span></td>
                    <td>{a ? `${a.integratedLufs} LUFS` : '—'}</td>
                    <td>{a ? `${gainFor(a.integratedLufs, a.peakDbfs) > 0 ? '+' : ''}${gainFor(a.integratedLufs, a.peakDbfs)} dB` : '—'}</td>
                    <td>{a ? `${a.cueIn.toFixed(2)} s` : '—'}</td>
                    <td>{a ? `${a.crossStart.toFixed(2)} s` : '—'}</td>
                    <td>{a ? `${a.cueOut.toFixed(2)} s` : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
