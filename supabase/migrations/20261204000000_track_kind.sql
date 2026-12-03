-- Nature des fichiers de la bibliothèque : musique, jingle ou voix posée sur une intro (a cappella).
-- Choisie à l’import, affichée et filtrable dans la bibliothèque, vérifiée à l’ajout dans une liste.
alter table public.tracks
  add column if not exists kind text not null default 'music' check (kind in ('music', 'jingle', 'voice'));
create index if not exists tracks_kind on public.tracks (kind);

-- Les fichiers déjà rangés dans des listes de jingles ou de voix prennent cette nature.
update public.tracks t set kind = 'jingle'
where t.kind = 'music' and exists (
  select 1 from public.playlist_tracks pt join public.playlists p on p.id = pt.playlist_id
  where pt.track_id = t.id and p.is_jingle
);
update public.tracks t set kind = 'voice'
where t.kind = 'music' and exists (
  select 1 from public.playlist_tracks pt join public.playlists p on p.id = pt.playlist_id
  where pt.track_id = t.id and p.is_overlay
);

select kind, count(*) as fichiers from public.tracks group by kind order by kind;
